import { Router } from "express"

import { MENU_ITEMS, ORDERS, USERS, collection } from "../db.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { toObjectId, userIdFilter } from "../helpers/ids.js"
import { isOrderStatus, orderStatsFor, toOrder } from "../helpers/orders.js"
import { readInt, readString, validationError } from "../helpers/validate.js"

/**
 * Customer order API.
 *
 * GET    /api/orders                 my orders (paginated)
 * GET    /api/orders/stats           my pending/accepted/rejected counters
 * GET    /api/orders/recent          short list for the overview
 * GET    /api/orders/:id             one order I am allowed to see
 * POST   /api/orders                 place an order
 * PATCH  /api/orders/:id/cancel      cancel my own pending order
 */
const router = Router()

router.use(requireAuth)

/** The customer may never order their own vendor item. */
async function findOrderableItem(itemId) {
  const objectId = toObjectId(itemId)
  if (!objectId) return { missing: true }

  const item = await collection(MENU_ITEMS).findOne({ _id: objectId })
  if (!item) return { missing: true }

  return { item }
}

/** POST /api/orders — Body: { itemId, deliveryDate, deliveryAddress, message } */
router.post("/", requireRole("customer"), async (req, res) => {
  const body = req.body ?? {}
  const itemId = readString(body.itemId, 64)
  const deliveryAddress = readString(body.deliveryAddress, 300)
  const message = readString(body.message, 500)
  const deliveryDateInput = readString(body.deliveryDate, 20)

  const errors = {}

  if (!itemId) errors.itemId = "Choose a menu item to order."

  if (deliveryAddress.length < 5 || deliveryAddress.length > 300) {
    errors.deliveryAddress = "Enter a delivery address between 5 and 300 characters."
  }

  if (message.length > 500) {
    errors.message = "Keep the special instructions under 500 characters."
  }

  const deliveryDate = parseDateOnly(deliveryDateInput)
  if (!deliveryDate) {
    errors.deliveryDate = "Choose a valid delivery date."
  } else if (deliveryDate.getTime() < startOfToday()) {
    errors.deliveryDate = "The delivery date cannot be in the past."
  }

  if (Object.keys(errors).length > 0) return validationError(res, errors)

  const { item, missing } = await findOrderableItem(itemId)
  if (missing) {
    return res.status(404).json({ error: "That menu item no longer exists." })
  }

  if (item.isApproved !== true || item.isActive === false) {
    return res
      .status(403)
      .json({ error: "This item is not available for ordering right now." })
  }

  if (String(item.vendorId) === req.user.id) {
    return res.status(403).json({ error: "You cannot order your own item." })
  }

  // The restaurant must still be open for business.
  const vendor = await collection(USERS).findOne(userIdFilter(String(item.vendorId)))
  if (!vendor || vendor.isBlocked) {
    return res
      .status(403)
      .json({ error: "This vendor is not accepting orders right now." })
  }

  // One active order per customer, item and delivery date.
  const duplicate = await collection(ORDERS).findOne({
    customerId: req.user.id,
    itemId: item._id.toString(),
    deliveryDate,
    status: { $in: ["pending", "accepted"] },
  })

  if (duplicate) {
    return res.status(409).json({
      error:
        "You already have an active order for this item on that delivery date.",
    })
  }

  const now = new Date()
  const price = item.price ?? 0

  const document = {
    itemId: item._id.toString(),
    vendorId: String(item.vendorId ?? ""),
    customerId: req.user.id,
    itemName: item.name,
    itemImage: item.image || "/images/hero-pizza.jpg",
    itemPrice: price,
    vendorName: item.vendorName || vendor.name || "",
    customerName: req.user.name || req.user.email,
    customerEmail: req.user.email,
    quantity: 1,
    total: price,
    status: "pending",
    deliveryDate,
    deliveryAddress,
    message,
    statusHistory: [{ status: "pending", at: now }],
    createdAt: now,
    updatedAt: now,
  }

  const result = await collection(ORDERS).insertOne(document)

  res.status(201).json({
    order: toOrder({ ...document, _id: result.insertedId }),
    message: "Your order was placed. The vendor will confirm it shortly.",
  })
})

/** GET /api/orders — only the signed-in customer's orders. */
router.get("/", async (req, res) => {
  const page = Math.max(1, readInt(req.query.page) ?? 1)
  const pageSize = Math.min(50, Math.max(1, readInt(req.query.pageSize) ?? 10))

  const filter = { customerId: req.user.id }
  if (typeof req.query.status === "string" && isOrderStatus(req.query.status)) {
    filter.status = req.query.status
  }

  const orders = collection(ORDERS)
  const total = await orders.countDocuments(filter)
  const pageCount = Math.max(1, Math.ceil(total / pageSize))

  const docs = await orders
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray()

  res.json({
    orders: docs.map(toOrder).filter(Boolean),
    total,
    page: Math.min(page, pageCount),
    pageSize,
    pageCount,
  })
})

/** GET /api/orders/stats */
router.get("/stats", async (req, res) => {
  res.json(await orderStatsFor({ customerId: req.user.id }))
})

/** GET /api/orders/recent?limit=5 */
router.get("/recent", async (req, res) => {
  const limit = Math.min(20, Math.max(1, readInt(req.query.limit) ?? 5))
  const docs = await collection(ORDERS)
    .find({ customerId: req.user.id })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .toArray()

  res.json({ orders: docs.map(toOrder).filter(Boolean) })
})

/**
 * GET /api/orders/:id — the customer who placed it, the vendor who received
 * it, and admins may all read the order.
 */
router.get("/:id", async (req, res) => {
  const order = await loadOrder(req.params.id)
  if (!order) return res.status(404).json({ error: "Order not found." })

  const viewer = req.user
  const mayView =
    viewer.role === "admin" ||
    String(order.customerId) === viewer.id ||
    String(order.vendorId) === viewer.id

  if (!mayView) {
    return res.status(403).json({ error: "You cannot view that order." })
  }

  res.json({ order: toOrder(order) })
})

/** PATCH /api/orders/:id/cancel — customers cancel their own pending orders. */
router.patch("/:id/cancel", requireRole("customer"), async (req, res) => {
  const order = await loadOrder(req.params.id)
  if (!order) return res.status(404).json({ error: "Order not found." })

  if (String(order.customerId) !== req.user.id) {
    return res.status(403).json({ error: "That order belongs to another customer." })
  }

  if (order.status !== "pending") {
    return res.status(409).json({
      error: "Only pending orders can be cancelled.",
      status: order.status,
    })
  }

  const now = new Date()
  await collection(ORDERS).updateOne(
    { _id: order._id, status: "pending" },
    {
      $set: { status: "cancelled", updatedAt: now },
      $push: { statusHistory: { status: "cancelled", at: now } },
    }
  )

  const updated = await collection(ORDERS).findOne({ _id: order._id })

  res.json({ order: toOrder(updated), message: "Your order was cancelled." })
})

async function loadOrder(id) {
  const objectId = toObjectId(id)
  if (!objectId) return null
  return collection(ORDERS).findOne({ _id: objectId })
}

/** "YYYY-MM-DD" (or any parseable date) → Date at local midnight-ish noon. */
function parseDateOnly(value) {
  if (!value) return null
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00.000Z`)
    : new Date(value)

  return Number.isNaN(date.getTime()) ? null : date
}

function startOfToday() {
  const now = new Date()
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
}

export default router
