/** Shapes Stripe payment records for the API (never mutated after creation). */

export function toTransaction(doc) {
  if (!doc || !doc._id) return null

  return {
    id: doc._id.toString(),
    vendorId: String(doc.vendorId ?? ""),
    vendorName: doc.vendorName ?? "",
    vendorEmail: doc.vendorEmail ?? "",
    plan: doc.plan ?? "premium",
    amount: doc.amount ?? 0,
    currency: doc.currency ?? "usd",
    stripeSessionId: doc.stripeSessionId ?? "",
    stripeSubscriptionId: doc.stripeSubscriptionId ?? "",
    status: doc.status ?? "pending",
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
  }
}
