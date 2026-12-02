import { MENU_ITEMS, collection } from "../db.js"

/**
 * Subscription plan rules.
 *
 * Free vendors may keep up to 3 items that are published or waiting for
 * review; Premium vendors have no limit. Rejected items never count.
 */

export const FREE_ACTIVE_ITEM_LIMIT = 3

export function activePlanLimitFor(plan) {
  return plan === "premium" ? Number.POSITIVE_INFINITY : FREE_ACTIVE_ITEM_LIMIT
}

/**
 * Items that count towards the plan limit: items that are live in the
 * public menu (approved and enabled). Pending or rejected items are free.
 */
function activePlanFilter(vendorId, excludeItemId = null) {
  const filter = {
    vendorId,
    isApproved: true,
    isActive: true,
    $or: [{ status: { $exists: false } }, { status: "approved" }],
  }

  if (excludeItemId) filter._id = { $ne: excludeItemId }

  return filter
}

export async function countActiveItems(vendorId, excludeItemId = null) {
  return collection(MENU_ITEMS).countDocuments(
    activePlanFilter(vendorId, excludeItemId)
  )
}

/**
 * Returns `{ allowed: true, activeCount, activeLimit, plan }` when the vendor
 * may publish another item, otherwise `{ allowed: false, ... }` with enough
 * information to build the "upgrade to Premium" message.
 */
export async function checkCanAddItem(vendorId, plan, excludeItemId = null) {
  const activeLimit = activePlanLimitFor(plan)
  const activeCount = await countActiveItems(vendorId, excludeItemId)

  return {
    allowed: activeCount < activeLimit,
    activeCount,
    activeLimit,
    plan: plan === "premium" ? "premium" : "free",
  }
}

export function planLimitMessage(plan, activeLimit = FREE_ACTIVE_ITEM_LIMIT) {
  if (plan === "premium") return "Your Premium plan is active."
  return `The Free plan allows ${activeLimit} active menu items. Upgrade to Premium to publish unlimited items.`
}
