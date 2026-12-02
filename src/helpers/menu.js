/**
 * Menu item rules shared by the public, vendor and admin routes.
 * Category slugs must stay in sync with `MENU_CATEGORIES` in
 * pizzahub-client/lib/menu.ts.
 */

export const MENU_CATEGORIES = [
  "classic",
  "vegetarian",
  "meat-lovers",
  "specialty",
  "sides",
  "beverages-desserts",
]

export const MENU_ITEM_STATUSES = ["pending", "approved", "rejected", "inactive"]

// Sort options accepted by GET /api/menu?sort=
export const MENU_SORTS = {
  newest: { createdAt: -1, _id: -1 },
  "price-asc": { price: 1, _id: -1 },
  "price-desc": { price: -1, _id: -1 },
  rating: { rating: -1, createdAt: -1 },
}

export function isMenuCategory(value) {
  return MENU_CATEGORIES.includes(value)
}

export function isMenuItemStatus(value) {
  return MENU_ITEM_STATUSES.includes(value)
}

export function slugify(value) {
  return String(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[-\s]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
}

/**
 * Everything the client already renders lives on the item document itself,
 * so the API returns it denormalised: `{ id, name, price, ... }`.
 */
export function toMenuItem(doc, reviews = null) {
  if (!doc || !doc._id) return null
  if (!doc.name || typeof doc.price !== "number") return null

  const status = isMenuItemStatus(doc.status)
    ? doc.status
    : doc.isApproved
      ? "approved"
      : "pending"

  const item = {
    id: doc._id.toString(),
    name: doc.name,
    slug: doc.slug || "",
    description: doc.description ?? "",
    price: doc.price,
    category: doc.category,
    image: doc.image || "/images/hero-pizza.jpg",
    rating: doc.rating ?? 0,
    reviewCount: doc.reviewCount ?? 0,
    prepTimeMinutes: doc.prepTimeMinutes ?? 20,
    isVegetarian: doc.isVegetarian ?? false,
    isSpicy: doc.isSpicy ?? false,
    isFeatured: doc.isFeatured ?? false,
    vendorId: doc.vendorId,
    vendorName: doc.vendorName,
    location: doc.location,
    status,
    isActive: doc.isActive !== false,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  }

  if (reviews) item.reviews = reviews

  return item
}

/** Only approved, active items are visible (and orderable) in public. */
export const PUBLIC_MENU_FILTER = { isApproved: true, isActive: true }

/** Mirrors the admin status filters used by the Next.js admin pages. */
export function menuItemStatusFilter(status) {
  if (status === "approved") {
    return {
      $or: [{ status: "approved" }, { status: { $exists: false }, isApproved: true }],
    }
  }
  if (status === "rejected") {
    return { $or: [{ status: "rejected" }, { isApproved: false, isActive: false }] }
  }
  return {
    $or: [{ status: "pending" }, { status: { $exists: false }, isApproved: false }],
  }
}
