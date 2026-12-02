import { ORDERS, collection } from "../db.js"
import { documentId } from "./ids.js"

export const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"]

/** Statuses that block a second order for the same item + delivery date. */
export const ACTIVE_ORDER_STATUSES = ["pending", "accepted"]

export function isOrderStatus(value) {
  return ORDER_STATUSES.includes(value)
}

/** Adds a row to the status timeline shown on the order details view. */
function historyEntry(status, at = new Date()) {
  return { status, at }
}

export function toOrder(doc) {
  if (!doc || !doc._id) return null

  const history = Array.isArray(doc.statusHistory) ? doc.statusHistory : []

  return {
    id: doc._id.toString(),
    itemId: String(doc.itemId ?? ""),
    itemName: doc.itemName ?? "",
    itemImage: doc.itemImage ?? "/images/hero-pizza.jpg",
    itemPrice: doc.itemPrice ?? doc.price ?? 0,
    quantity: doc.quantity ?? 1,
    total: doc.total ?? doc.price ?? 0,
    vendorId: String(doc.vendorId ?? ""),
    vendorName: doc.vendorName ?? "",
    customerId: String(doc.customerId ?? ""),
    customerName: doc.customerName ?? "",
    customerEmail: doc.customerEmail ?? "",
    status: isOrderStatus(doc.status) ? doc.status : "pending",
    deliveryDate: doc.deliveryDate
      ? new Date(doc.deliveryDate).toISOString()
      : null,
    deliveryAddress: doc.deliveryAddress ?? "",
    message: doc.message ?? "",
    statusHistory: history.map((entry) => ({
      status: entry.status,
      at: entry.at ? new Date(entry.at).toISOString() : null,
    })),
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  }
}

export async function orderStatsFor(filter) {
  const [total, pending, accepted, rejected, cancelled] = await Promise.all([
    collection(ORDERS).countDocuments(filter),
    collection(ORDERS).countDocuments({ ...filter, status: "pending" }),
    collection(ORDERS).countDocuments({ ...filter, status: "accepted" }),
    collection(ORDERS).countDocuments({ ...filter, status: "rejected" }),
    collection(ORDERS).countDocuments({ ...filter, status: "cancelled" }),
  ])

  return { total, pending, accepted, rejected, cancelled }
}

export { historyEntry, documentId }
