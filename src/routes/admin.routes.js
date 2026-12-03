import { Router } from "express"

import { MENU_ITEMS, TRANSACTIONS, USERS, collection } from "../db.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { escapeRegExp, toObjectId, userIdFilter } from "../helpers/ids.js"
import {
  isMenuItemStatus,
  menuItemStatusFilter,
  toMenuItem,
} from "../helpers/menu.js"
import { checkCanAddItem, planLimitMessage } from "../helpers/plan.js"
import { readInt, readString, validationError } from "../helpers/validate.js"
import { toTransaction } from "../helpers/transactions.js"

/**
 * Admin API — user management, menu review and the read-only transaction log.
 *
 * Transactions are deliberately write-only for the system (the Stripe webhook
 * is the only place that creates them): there is no PATCH/DELETE route, so an
 * admin cannot turn a failed payment into a successful one.
 */
const router = Router()

router.use(requireAuth, requireRole("admin"))

/* -------------------------------------------------------------------------- */
/* Stats                                                                       */
/* -------------------------------------------------------------------------- */

/** GET /api/admin/stats — every counter the admin overview renders. */
router.get("/stats", async (_req, res) => {
  const users = collection(USERS)
  const items = collection(MENU_ITEMS)
  const transactions = collection(TRANSACTIONS)

  const [
    totalUsers,
    totalVendors,
    totalAdmins,
    blockedUsers,
    totalItems,
    activeItems,
    pendingItems,
    totalTransactions,
    succeededTransactions,
    revenue,
  ] = await Promise.all([
    users.countDocuments({}),
    users.countDocuments({ role: "vendor" }),
    users.countDocuments({ role: "admin" }),
    users.countDocuments({ isBlocked: true }),
    items.countDocuments({}),
    items.countDocuments({ isApproved: true, isActive: true }),
    items.countDocuments(menuItemStatusFilter("pending")),
    transactions.countDocuments({}),
    transactions.countDocuments({ status: "succeeded" }),
    aggregateAmount(transactions, { status: "succeeded" }),
  ])

  res.json({
    userStats: {
      total: totalUsers,
      vendors: totalVendors,
      customers: Math.max(0, totalUsers - totalVendors - totalAdmins),
      admins: totalAdmins,
      blocked: blockedUsers,
    },
    menuStats: { total: totalItems, active: activeItems, pending: pendingItems },
    transactionStats: {
      total: totalTransactions,
      succeeded: succeededTransactions,
      revenue,
    },
  })
})

async function aggregateAmount(transactions, filter) {
  const rows = await transactions
    .aggregate([{ $match: filter }, { $group: { _id: null, total: { $sum: "$amount" } } }])
    .toArray()
  return rows[0]?.total ?? 0
}

/* -------------------------------------------------------------------------- */
/* Users                                                                       */
/* -------------------------------------------------------------------------- */

function toAdminUser(doc) {
  return {
    id: doc._id.toString(),
    name: doc.name ?? "",
    email: doc.email ?? "",
    image: doc.image ?? "",
    role: normalizeRole(doc.role),
    isBlocked: doc.isBlocked === true,
    plan: doc.subscriptionPlan === "premium" ? "premium" : "free",
    emailVerified: doc.emailVerified === true,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
  }
}

function normalizeRole(role) {
  return role === "vendor" || role === "admin" ? role : "customer"
}

/** GET /api/admin/users — ?q=&role=&page=&pageSize= */
router.get("/users", async (req, res) => {
  const page = Math.max(1, readInt(req.query.page) ?? 1)
  const pageSize = Math.min(50, Math.max(1, readInt(req.query.pageSize) ?? 10))
  const query = readString(req.query.q, 100)
  const role = readString(req.query.role, 20)

  const clauses = []

  if (query) {
    const pattern = new RegExp(escapeRegExp(query), "i")
    clauses.push({ $or: [{ name: pattern }, { email: pattern }] })
  }

  if (role === "customer") {
    // Accounts created before roles existed still behave like customers.
    clauses.push({ role: { $nin: ["vendor", "admin"] } })
  } else if (role === "vendor" || role === "admin") {
    clauses.push({ role })
  }

  const filter = clauses.length ? { $and: clauses } : {}
  const users = collection(USERS)

  const total = await users.countDocuments(filter)
  const pageCount = Math.max(1, Math.ceil(total / pageSize))

  const docs = await users
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray()

  res.json({
    users: docs.map(toAdminUser),
    total,
    page: Math.min(page, pageCount),
    pageSize,
    pageCount,
  })
})

/** GET /api/admin/users/:id — one user, used by the block/unblock dialog. */
router.get("/users/:id", async (req, res) => {
  const doc = await collection(USERS).findOne(userIdFilter(req.params.id))

  if (!doc) return res.status(404).json({ error: "User not found." })

  res.json({ user: toAdminUser(doc) })
})

/** PATCH /api/admin/users/:id — Body: { isBlocked: true | false } */
router.patch("/users/:id", async (req, res) => {
  const targetId = req.params.id
  if (targetId === req.user.id) {
    return res.status(400).json({ error: "You cannot block your own account." })
  }

  const target = await collection(USERS).findOne(userIdFilter(targetId))
  if (!target) return res.status(404).json({ error: "User not found." })

  const nextBlocked = req.body?.isBlocked
  if (typeof nextBlocked !== "boolean") {
    return res.status(400).json({ error: "Invalid block status." })
  }

  if (normalizeRole(target.role) === "admin") {
    return res
      .status(403)
      .json({ error: "Admin accounts cannot be blocked." })
  }

  await collection(USERS).updateOne(
    userIdFilter(targetId),
    { $set: { isBlocked: nextBlocked, updatedAt: new Date() } }
  )

  res.json({
    ok: true,
    isBlocked: nextBlocked,
    message: nextBlocked ? "User blocked." : "User unblocked.",
  })
})

/* -------------------------------------------------------------------------- */
/* Menu review                                                                 */
/* -------------------------------------------------------------------------- */

/** GET /api/admin/menu — ?q=&category=&vendorId=&status=&page=&pageSize= */
router.get("/menu", async (req, res) => {
  const page = Math.max(1, readInt(req.query.page) ?? 1)
  const pageSize = Math.min(50, Math.max(1, readInt(req.query.pageSize) ?? 10))
  const query = readString(req.query.q, 100)
  const category = readString(req.query.category, 60)
  const vendorId = readString(req.query.vendorId, 64)
  const status = readString(req.query.status, 20)

  const clauses = []

  if (query) clauses.push({ name: new RegExp(escapeRegExp(query), "i") })
  if (category) clauses.push({ category })
  if (vendorId) clauses.push({ vendorId })
  if (status && isMenuItemStatus(status)) {
    clauses.push(menuItemStatusFilter(status))
  }

  const filter = clauses.length ? { $and: clauses } : {}
  const items = collection(MENU_ITEMS)

  const total = await items.countDocuments(filter)
  const pageCount = Math.max(1, Math.ceil(total / pageSize))

  const docs = await items
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray()

  res.json({
    items: docs.map((doc) => toMenuItem(doc)).filter(Boolean),
    total,
    page: Math.min(page, pageCount),
    pageSize,
    pageCount,
  })
})

/** GET /api/admin/menu/vendors — vendor filter options. */
router.get("/menu/vendors", async (_req, res) => {
  const rows = await collection(MENU_ITEMS)
    .aggregate([
      { $match: { vendorId: { $type: "string" } } },
      { $group: { _id: "$vendorId", name: { $first: "$vendorName" } } },
      { $sort: { name: 1 } },
    ])
    .toArray()

  res.json({
    vendors: rows
      .filter((row) => row._id)
      .map((row) => ({ id: row._id, name: row.name || "Unknown vendor" })),
  })
})

/** GET /api/admin/menu/pending — pending review queue count. */
router.get("/menu/pending-count", async (_req, res) => {
  const count = await collection(MENU_ITEMS).countDocuments(
    menuItemStatusFilter("pending")
  )
  res.json({ count })
})

/**
 * PATCH /api/admin/menu/:id
 * Body: { status?: "approved" | "rejected" | "pending", isActive?: boolean }
 *
 * Approving checks the vendor's Free-plan limit, so a free vendor can never
 * end up with more than 3 live items.
 */
router.patch("/menu/:id", async (req, res) => {
  const objectId = toObjectId(req.params.id)
  if (!objectId) return res.status(404).json({ error: "Menu item not found." })

  const item = await collection(MENU_ITEMS).findOne({ _id: objectId })
  if (!item) return res.status(404).json({ error: "Menu item not found." })

  const { status, isActive } = req.body ?? {}
  const patch = { updatedAt: new Date() }

  if (status !== undefined) {
    if (!["approved", "rejected", "pending", "inactive"].includes(status)) {
      return res.status(400).json({ error: "Unknown review decision." })
    }

    if (status === "approved") {
      const planCheck = await checkCanAddItem(
        String(item.vendorId ?? ""),
        await planOf(String(item.vendorId ?? "")),
        item._id
      )
      if (!planCheck.allowed) {
        return res.status(403).json({
          error: `${item.vendorName || "This vendor"} cannot publish another item yet. ${planLimitMessage(
            planCheck.plan,
            planCheck.activeLimit
          )}`,
          code: "PLAN_LIMIT",
        })
      }
    }

    patch.status = status
    patch.isApproved = status === "approved"
    if (status === "rejected") patch.isActive = false
    if (status === "approved") patch.isActive = true
  }

  if (typeof isActive === "boolean") {
    if (isActive && item.status !== "approved") {
      return res
        .status(400)
        .json({ error: "Only approved items can be published or unpublished." })
    }

    if (isActive) {
      const planCheck = await checkCanAddItem(
        String(item.vendorId ?? ""),
        await planOf(String(item.vendorId ?? "")),
        item._id
      )
      if (!planCheck.allowed) {
        return res.status(403).json({
          error: `${item.vendorName || "This vendor"} has reached their plan limit. ${planLimitMessage(
            planCheck.plan,
            planCheck.activeLimit
          )}`,
          code: "PLAN_LIMIT",
        })
      }
    }

    patch.isActive = isActive
  }

  if (Object.keys(patch).length === 1) {
    return res.status(400).json({ error: "Nothing to update." })
  }

  await collection(MENU_ITEMS).updateOne({ _id: objectId }, { $set: patch })
  const updated = await collection(MENU_ITEMS).findOne({ _id: objectId })

  res.json({ item: toMenuItem(updated), message: "Menu item updated." })
})

async function planOf(vendorId) {
  if (!vendorId) return "free"
  const vendor = await collection(USERS).findOne(userIdFilter(vendorId))
  return vendor?.subscriptionPlan === "premium" ? "premium" : "free"
}

/** DELETE /api/admin/menu/:id */
router.delete("/menu/:id", async (req, res) => {
  const objectId = toObjectId(req.params.id)
  if (!objectId) return res.status(404).json({ error: "Menu item not found." })

  const item = await collection(MENU_ITEMS).findOne({ _id: objectId })
  if (!item) return res.status(404).json({ error: "Menu item not found." })

  await collection(MENU_ITEMS).deleteOne({ _id: objectId })

  res.json({ ok: true, message: "Menu item deleted." })
})

/* -------------------------------------------------------------------------- */
/* Transactions (read-only)                                                    */
/* -------------------------------------------------------------------------- */

/** GET /api/admin/transactions — ?page=&pageSize=&status=&vendorId= */
router.get("/transactions", async (req, res) => {
  const page = Math.max(1, readInt(req.query.page) ?? 1)
  const pageSize = Math.min(50, Math.max(1, readInt(req.query.pageSize) ?? 10))
  const status = readString(req.query.status, 20)
  const vendorId = readString(req.query.vendorId, 64)

  const filter = {}
  if (status) filter.status = status
  if (vendorId) filter.vendorId = vendorId

  const transactions = collection(TRANSACTIONS)
  const total = await transactions.countDocuments(filter)
  const pageCount = Math.max(1, Math.ceil(total / pageSize))

  const docs = await transactions
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray()

  const succeeded = await transactions.countDocuments({ status: "succeeded" })
  const revenue = await aggregateAmount(transactions, { status: "succeeded" })

  res.json({
    transactions: docs.map(toTransaction),
    total,
    page: Math.min(page, pageCount),
    pageSize,
    pageCount,
    stats: { total, succeeded, revenue },
  })
})

export default router
