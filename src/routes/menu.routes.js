import { Router } from "express"

import { MENU_ITEMS, collection } from "../db.js"
import { optionalAuth, requireAuth, requireRole } from "../middleware/auth.js"
import { escapeRegExp, toObjectId } from "../helpers/ids.js"
import {
  MENU_CATEGORIES,
  MENU_SORTS,
  PUBLIC_MENU_FILTER,
  isMenuCategory,
  toMenuItem,
} from "../helpers/menu.js"

/**
 * Public menu API.
 *
 * GET  /api/menu                 list + search + filter + sort + pagination
 * GET  /api/menu/categories      how many approved items per category
 * GET  /api/menu/:id             one item (with its reviews)
 * POST /api/menu/:id/reviews     customers rate an item they did not make
 */
const router = Router()

const DEFAULT_SORT = { isFeatured: -1, rating: -1, createdAt: -1, _id: -1 }
const DEFAULT_PAGE_SIZE = 12
const MAX_PAGE_SIZE = 60

/**
 * Reads the window the caller asked for.
 *
 * `pageSize=all` (or `pageSize=0`) means "no window" — return every matching
 * item in one response. The public menu page uses that so the whole catalogue
 * renders at once instead of hiding items behind page links.
 *
 * Anything else is a normal window, capped at MAX_PAGE_SIZE.
 */
function parsePagination(query) {
  const raw = query.pageSize ?? query.limit

  if (raw === "all" || raw === "0") {
    return { page: 1, pageSize: 0, skip: 0 }
  }

  const page = Math.max(1, Number.parseInt(query.page, 10) || 1)
  const pageSize = Math.min(
    MAX_PAGE_SIZE,
    Math.max(1, Number.parseInt(raw, 10) || DEFAULT_PAGE_SIZE)
  )
  return { page, pageSize, skip: (page - 1) * pageSize }
}

/**
 * GET /api/menu
 * Query params: search, category, location, sort, featured, page, pageSize,
 * limit (alias for pageSize). `pageSize=all` returns every match.
 * Only approved + active items are returned.
 */
router.get("/", optionalAuth, async (req, res) => {
  const { search, category, location, featured, sort } = req.query
  const { page, pageSize, skip } = parsePagination(req.query)

  const filter = { ...PUBLIC_MENU_FILTER }

  if (category) {
    if (!isMenuCategory(category)) {
      return res.status(400).json({ error: "Unknown menu category." })
    }
    filter.category = category
  }

  if (typeof search === "string" && search.trim()) {
    const pattern = new RegExp(escapeRegExp(search.trim()), "i")
    filter.$or = [{ name: pattern }, { description: pattern }]
  }

  if (typeof location === "string" && location.trim()) {
    filter.location = new RegExp(escapeRegExp(location.trim()), "i")
  }

  if (featured === "true" || featured === "1") {
    filter.isFeatured = true
  }

  const sortSpec =
    typeof sort === "string" && MENU_SORTS[sort] ? MENU_SORTS[sort] : DEFAULT_SORT

  const db = collection(MENU_ITEMS)
  const total = await db.countDocuments(filter)

  // pageSize === 0 means the caller wants everything, so there is one page
  // and no window to apply.
  const fetchAll = pageSize === 0
  const pageCount = fetchAll ? 1 : Math.max(1, Math.ceil(total / pageSize))

  let cursor = db.find(filter).sort(sortSpec)
  if (!fetchAll) cursor = cursor.skip(skip).limit(pageSize)
  const docs = await cursor.toArray()

  const items = docs.map((doc) => toMenuItem(doc)).filter(Boolean)

  res.json({ items, total, page, pageSize, pageCount, count: items.length })
})

/** GET /api/menu/categories — counts used by the home page grid. */
router.get("/categories", async (_req, res) => {
  const rows = await collection(MENU_ITEMS)
    .aggregate([
      { $match: PUBLIC_MENU_FILTER },
      { $group: { _id: "$category", count: { $sum: 1 } } },
    ])
    .toArray()

  const counts = Object.fromEntries(MENU_CATEGORIES.map((slug) => [slug, 0]))

  for (const row of rows) {
    if (isMenuCategory(row._id)) counts[row._id] = row.count
  }

  res.json({ counts })
})

/** Loads a menu document and its embedded reviews (newest first, max 30). */
async function loadItemWithReviews(id) {
  const objectId = toObjectId(id)
  if (!objectId) return null

  const doc = await collection(MENU_ITEMS).findOne({ _id: objectId })
  if (!doc) return null

  const reviews = Array.isArray(doc.reviews) ? doc.reviews.slice(-30).reverse() : []

  const safeReviews = reviews.map((review) => ({
    customerId: String(review.customerId ?? ""),
    customerName: review.customerName ?? "Customer",
    customerImage: review.customerImage ?? "",
    rating: Number(review.rating) || 0,
    comment: review.comment ?? "",
    createdAt: review.createdAt
      ? new Date(review.createdAt).toISOString()
      : null,
  }))

  return { doc, reviews: safeReviews }
}

/**
 * GET /api/menu/:id
 * Public visitors only see approved + active items. The owning vendor and
 * admins may preview their own / pending items.
 */
router.get("/:id", optionalAuth, async (req, res) => {
  const loaded = await loadItemWithReviews(req.params.id)

  if (!loaded) {
    return res.status(404).json({ error: "We could not find that menu item." })
  }

  const { doc, reviews } = loaded
  const isPublic = doc.isApproved === true && doc.isActive !== false

  if (!isPublic) {
    const viewer = req.user
    const mayView =
      viewer &&
      (viewer.role === "admin" ||
        (viewer.role === "vendor" && String(doc.vendorId) === viewer.id))

    if (!mayView) {
      return res.status(404).json({ error: "We could not find that menu item." })
    }
  }

  res.json({ item: toMenuItem(doc, reviews) })
})

/**
 * POST /api/menu/:id/reviews
 * Body: { rating: 1-5, comment }
 * Customers only; you cannot review your own item; one review per customer.
 */
router.post(
  "/:id/reviews",
  requireAuth,
  requireRole("customer"),
  async (req, res) => {
    const loaded = await loadItemWithReviews(req.params.id)

    if (!loaded) {
      return res.status(404).json({ error: "We could not find that menu item." })
    }

    const { doc } = loaded

    if (doc.isApproved !== true || doc.isActive === false) {
      return res
        .status(403)
        .json({ error: "This item is not open for reviews yet." })
    }

    if (String(doc.vendorId) === req.user.id) {
      return res
        .status(403)
        .json({ error: "You cannot review your own menu item." })
    }

    const rating = Number.parseInt(req.body?.rating, 10)
    const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : ""

    const errors = {}
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      errors.rating = "Choose a rating between 1 and 5."
    }
    if (comment.length > 500) {
      errors.comment = "Keep your review under 500 characters."
    }
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({ error: "Validation failed.", errors })
    }

    const now = new Date()
    const review = {
      customerId: req.user.id,
      customerName: req.user.name || req.user.email,
      customerImage: req.user.image || "",
      rating,
      comment,
      createdAt: now,
    }

    const reviews = Array.isArray(doc.reviews) ? [...doc.reviews] : []
    const existingIndex = reviews.findIndex(
      (entry) => String(entry.customerId) === req.user.id
    )

    if (existingIndex >= 0) {
      reviews[existingIndex] = review
    } else {
      reviews.push(review)
    }

    const ratings = reviews.map((entry) => Number(entry.rating) || 0)
    const average = ratings.reduce((sum, value) => sum + value, 0) / ratings.length

    await collection(MENU_ITEMS).updateOne(
      { _id: doc._id },
      {
        $set: {
          reviews,
          rating: Math.round(average * 10) / 10,
          reviewCount: reviews.length,
          updatedAt: now,
        },
      }
    )

    res.status(existingIndex >= 0 ? 200 : 201).json({
      message:
        existingIndex >= 0
          ? "Your review was updated."
          : "Thanks for your review!",
      reviewCount: reviews.length,
      rating: Math.round(average * 10) / 10,
    })
  }
)

export default router
