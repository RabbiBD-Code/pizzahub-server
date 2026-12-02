import { Router } from "express"

import { MENU_ITEMS, ORDERS, collection } from "../db.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { toObjectId } from "../helpers/ids.js"
import {
  isMenuCategory,
  isMenuItemStatus,
  slugify,
  toMenuItem,
} from "../helpers/menu.js"
import { checkCanAddItem, planLimitMessage } from "../helpers/plan.js"
import {
  isOrderStatus,
  orderStatsFor,
  toOrder,
} from "../helpers/orders.js"
import { safeImageName, uploadBase64ToImgBB } from "../helpers/imgbb.js"
import { readInt, readString, validationError } from "../helpers/validate.js"

/**
 * Vendor API — everything a restaurant owner can do.
 *
 * Every route runs behind `requireAuth` + `requireRole("vendor")`, and every
 * item/order lookup also checks that the document really belongs to the
 * signed-in vendor, so a token from one vendor can never touch another's data.
 */
const router = Router()

router.use(requireAuth, requireRole("vendor"))

const MAX_NAME = 80
const MAX_DESCRIPTION = 600
const MAX_LOCATION = 120
const MAX_PRICE = 100_000

/* -------------------------------------------------------------------------- */
/* Menu items                                                                  */
/* -------------------------------------------------------------------------- */

async function vendorMenuStats(vendorId) {
  const items = collection(MENU_ITEMS)

  const [total, active, pending, rejected] = await Promise.all([
    items.countDocuments({ vendorId }),
    items.countDocuments({
      vendorId,
      isApproved: true,
      isActive: true,
      $or: [{ status: { $exists: false } }, { status: "approved" }],
    }),
    items.countDocuments({
      vendorId,
      $or: [
        { status: "pending" },
        { status: { $exists: false }, isApproved: false },
      ],
    }),
    items.countDocuments({
      vendorId,
      $or: [{ status: "rejected" }, { isApproved: false, isActive: false }],
    }),
  ])

  return { total, active, pending, rejected }
}

/** Loads an item and proves the signed-in vendor owns it. */
async function loadOwnItem(id, vendorId) {
  const objectId = toObjectId(id)
  if (!objectId) {
    return {
      failure: {
        status: 404,
        body: { error: "We could not find that menu item." },
      },
    }
  }

  const doc = await collection(MENU_ITEMS).findOne({ _id: objectId })

  if (!doc) {
    return {
      failure: { status: 404, body: { error: "We could not find that menu item." } },
    }
  }

  if (String(doc.vendorId) !== vendorId) {
    return {
      failure: {
        status: 403,
        body: { error: "That menu item belongs to another vendor." },
      },
    }
  }

  return { doc }
}

/** Validates the shared create / update payload. */
function validateMenuItem(body, { partial = false } = {}) {
  const errors = {}

  const name = readString(body.name ?? body.itemName, MAX_NAME)
  const category = readString(body.category, 60)
  const description = readString(body.description, MAX_DESCRIPTION)
  const location = readString(body.location, MAX_LOCATION)
  const priceRaw = body.price

  if (!partial || body.name !== undefined || body.itemName !== undefined) {
    if (name.length < 2 || name.length > MAX_NAME) {
      errors.name = `Enter an item name between 2 and ${MAX_NAME} characters.`
    }
  }

  if (!partial || body.category !== undefined) {
    if (!isMenuCategory(category)) errors.category = "Choose a valid category."
  }

  if (!partial || body.description !== undefined) {
    if (description.length < 10 || description.length > MAX_DESCRIPTION) {
      errors.description = `Describe the item in 10–${MAX_DESCRIPTION} characters.`
    }
  }

  if (!partial || body.price !== undefined) {
    const price = Number(priceRaw)
    if (!Number.isInteger(price) || price < 1 || price > MAX_PRICE) {
      errors.price = "Enter a whole number price between 1 and 100,000."
    }
  }

  if (!partial || body.location !== undefined) {
    if (location.length < 2 || location.length > MAX_LOCATION) {
      errors.location = "Add the area and city, for example Dhanmondi, Dhaka."
    }
  }

  return { errors, values: { name, category, description, location } }
}

/** GET /api/vendor/menu — all of this vendor's items (optional ?status=). */
router.get("/menu", async (req, res) => {
  const filter = { vendorId: req.user.id }

  if (typeof req.query.status === "string" && isMenuItemStatus(req.query.status)) {
    filter.status = req.query.status
  }

  const docs = await collection(MENU_ITEMS)
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .toArray()

  res.json({ items: docs.map((doc) => toMenuItem(doc)).filter(Boolean) })
})

/** GET /api/vendor/menu/stats — counters for the overview cards. */
router.get("/menu/stats", async (req, res) => {
  res.json(await vendorMenuStats(req.user.id))
})

/** GET /api/vendor/subscription — plan usage for the subscription page. */
router.get("/subscription", async (req, res) => {
  const activeItems = await checkCanAddItem(req.user.id, req.user.subscriptionPlan)

  res.json({
    plan: req.user.subscriptionPlan,
    expiresAt: req.user.subscriptionExpiresAt,
    activeItems: activeItems.activeCount,
    activeLimit: Number.isFinite(activeItems.activeLimit)
      ? activeItems.activeLimit
      : null,
    freeLimit: 3,
  })
})

/**
 * POST /api/vendor/menu — create an item.
 *
 * Body: { name, category, description, price, location,
 *         image? (URL), imageBase64?, fileName?, isVegetarian?, isSpicy? }
 *
 * New items always start as "pending" so an admin has to approve them, and
 * the Free plan can only keep 3 live items.
 */
router.post("/menu", async (req, res) => {
  const body = req.body ?? {}
  const { errors, values } = validateMenuItem(body)

  if (Object.keys(errors).length > 0) return validationError(res, errors)

  const planCheck = await checkCanAddItem(req.user.id, req.user.subscriptionPlan)
  if (!planCheck.allowed) {
    return res.status(403).json({
      error: planLimitMessage(planCheck.plan, planCheck.activeLimit),
      code: "PLAN_LIMIT",
      activeItems: planCheck.activeCount,
      activeLimit: planCheck.activeLimit,
    })
  }

  // Image: either an already-hosted URL or raw base64 uploaded right here.
  let imageUrl = readString(body.image, 500)

  if (!imageUrl && typeof body.imageBase64 === "string" && body.imageBase64) {
    try {
      imageUrl = await uploadBase64ToImgBB(
        body.imageBase64,
        safeImageName(readString(body.fileName, 60))
      )
    } catch (error) {
      return res.status(400).json({ error: error.message })
    }
  }

  if (!imageUrl) {
    return validationError(res, { image: "Choose an item image." })
  }

  const price = Number(body.price)
  const now = new Date()
  const slug = `${slugify(values.name) || "menu-item"}-${now
    .getTime()
    .toString(36)}`

  const document = {
    name: values.name,
    slug,
    description: values.description,
    price,
    category: values.category,
    image: imageUrl,
    location: values.location,
    vendorId: req.user.id,
    vendorName: req.user.name || req.user.email,
    status: "pending",
    isApproved: false,
    isActive: true,
    isFeatured: false,
    isVegetarian: body.isVegetarian === true || body.isVegetarian === "true",
    isSpicy: body.isSpicy === true || body.isSpicy === "true",
    prepTimeMinutes: readInt(body.prepTimeMinutes) ?? 20,
    rating: 0,
    reviewCount: 0,
    reviews: [],
    createdAt: now,
    updatedAt: now,
  }

  const result = await collection(MENU_ITEMS).insertOne(document)

  res.status(201).json({
    item: toMenuItem({ ...document, _id: result.insertedId }),
    message: `${values.name} was submitted for review.`,
  })
})

/**
 * PATCH /api/vendor/menu/:id — update an item the vendor owns.
 * Approval status, featured flag and ownership are never editable here.
 */
router.patch("/menu/:id", async (req, res) => {
  const loaded = await loadOwnItem(req.params.id, req.user.id)
  if (loaded.failure) {
    return res
      .status(loaded.failure.status)
      .json(loaded.failure.body)
  }

  const { doc } = loaded
  const body = req.body ?? {}
  const patch = {}

  if (body.name !== undefined || body.itemName !== undefined) {
    const { errors, values } = validateMenuItem(body)
    if (errors.name) return validationError(res, errors)
    patch.name = values.name
  }

  if (body.category !== undefined) {
    const category = readString(body.category, 60)
    if (!isMenuCategory(category)) {
      return validationError(res, { category: "Choose a valid category." })
    }
    patch.category = category
  }

  if (body.description !== undefined) {
    const description = readString(body.description, MAX_DESCRIPTION)
    if (description.length < 10 || description.length > MAX_DESCRIPTION) {
      return validationError(res, {
        description: `Describe the item in 10–${MAX_DESCRIPTION} characters.`,
      })
    }
    patch.description = description
  }

  if (body.price !== undefined) {
    const price = Number(body.price)
    if (!Number.isInteger(price) || price < 1 || price > MAX_PRICE) {
      return validationError(res, {
        price: "Enter a whole number price between 1 and 100,000.",
      })
    }
    patch.price = price
  }

  if (body.location !== undefined) {
    const location = readString(body.location, MAX_LOCATION)
    if (location.length < 2 || location.length > MAX_LOCATION) {
      return validationError(res, {
        location: "Add the area and city, for example Dhanmondi, Dhaka.",
      })
    }
    patch.location = location
  }

  if (typeof body.imageBase64 === "string" && body.imageBase64) {
    try {
      patch.image = await uploadBase64ToImgBB(
        body.imageBase64,
        safeImageName(readString(body.fileName, 60))
      )
    } catch (error) {
      return res.status(400).json({ error: error.message })
    }
  }

  // Availability toggle — re-enabling a live item must respect the plan limit.
  const nextActive = body.isActive
  if (typeof nextActive === "boolean") {
    const currentlyActive = doc.isActive !== false

    if (nextActive && !currentlyActive) {
      const planCheck = await checkCanAddItem(
        req.user.id,
        req.user.subscriptionPlan,
        doc._id
      )
      if (!planCheck.allowed) {
        return res.status(403).json({
          error: planLimitMessage(planCheck.plan, planCheck.activeLimit),
          code: "PLAN_LIMIT",
        })
      }
    }

    patch.isActive = nextActive
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: "Nothing to update." })
  }

  patch.updatedAt = new Date()

  await collection(MENU_ITEMS).updateOne(
    { _id: doc._id },
    { $set: patch }
  )

  const updated = await collection(MENU_ITEMS).findOne({ _id: doc._id })

  res.json({ item: toMenuItem(updated), message: "Menu item updated." })
})

/** DELETE /api/vendor/menu/:id */
router.delete("/menu/:id", async (req, res) => {
  const loaded = await loadOwnItem(req.params.id, req.user.id)
  if (loaded.failure) {
    return res.status(loaded.failure.status).json(loaded.failure.body)
  }

  await collection(MENU_ITEMS).deleteOne({ _id: loaded.doc._id })

  res.json({ ok: true, message: "Menu item deleted." })
})

/* -------------------------------------------------------------------------- */
/* Customer orders for this vendor                                            */
/* -------------------------------------------------------------------------- */

/** GET /api/vendor/orders — paginated, newest first (?status=&page=&pageSize=) */
router.get("/orders", async (req, res) => {
  const page = Math.max(1, readInt(req.query.page) ?? 1)
  const pageSize = Math.min(50, Math.max(1, readInt(req.query.pageSize) ?? 10))

  const filter = { vendorId: req.user.id }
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

/** GET /api/vendor/orders/recent?limit=5 — short list for the overview. */
router.get("/orders/recent", async (req, res) => {
  const limit = Math.min(20, Math.max(1, readInt(req.query.limit) ?? 5))

  const docs = await collection(ORDERS)
    .find({ vendorId: req.user.id })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .toArray()

  res.json({ orders: docs.map(toOrder).filter(Boolean) })
})

/** GET /api/vendor/orders/stats — pending / accepted / rejected counters. */
router.get("/orders/stats", async (req, res) => {
  res.json(await orderStatsFor({ vendorId: req.user.id }))
})

/**
 * PATCH /api/vendor/orders/:id — accept or reject a pending order.
 * Body: { action: "accept" | "reject" }
 */
router.patch("/orders/:id", async (req, res) => {
  const objectId = toObjectId(req.params.id)
  if (!objectId) return res.status(404).json({ error: "Order not found." })

  const order = await collection(ORDERS).findOne({ _id: objectId })

  if (!order) return res.status(404).json({ error: "Order not found." })
  if (String(order.vendorId) !== req.user.id) {
    return res
      .status(403)
      .json({ error: "That order belongs to another vendor." })
  }
  if (order.status !== "pending") {
    return res.status(409).json({
      error: "This order has already been handled.",
      status: order.status,
    })
  }

  const action = readString(req.body?.action, 10).toLowerCase()
  if (action !== "accept" && action !== "reject") {
    return res
      .status(400)
      .json({ error: "Choose to accept or reject this order." })
  }

  const status = action === "accept" ? "accepted" : "rejected"
  const now = new Date()

  await collection(ORDERS).updateOne(
    { _id: objectId, status: "pending" },
    {
      $set: { status, updatedAt: now },
      $push: { statusHistory: { status, at: now } },
    }
  )

  const updated = await collection(ORDERS).findOne({ _id: objectId })

  res.json({
    order: toOrder(updated),
    message: `Order ${status}.`,
  })
})

/* -------------------------------------------------------------------------- */
/* Overview                                                                    */
/* -------------------------------------------------------------------------- */

/** GET /api/vendor — everything the vendor overview page needs. */
router.get("/", async (req, res) => {
  const [menu, orders, planUsage] = await Promise.all([
    vendorMenuStats(req.user.id),
    orderStatsFor({ vendorId: req.user.id }),
    checkCanAddItem(req.user.id, req.user.subscriptionPlan),
  ])

  res.json({
    menu,
    orders,
    plan: {
      plan: req.user.subscriptionPlan,
      expiresAt: req.user.subscriptionExpiresAt,
      activeItems: planUsage.activeCount,
      activeLimit: Number.isFinite(planUsage.activeLimit)
        ? planUsage.activeLimit
        : null,
    },
  })
})

export default router
