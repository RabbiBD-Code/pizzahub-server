import { Router } from "express"
import Stripe from "stripe"

import { TRANSACTIONS, USERS, collection } from "../db.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { userIdFilter } from "../helpers/ids.js"
import { toTransaction } from "../helpers/transactions.js"
import { FREE_ACTIVE_ITEM_LIMIT, checkCanAddItem } from "../helpers/plan.js"
import { readInt, readString } from "../helpers/validate.js"

/**
 * Stripe Checkout for the vendor Premium plan (30 days).
 *
 *   POST   /api/subscription/checkout        create a Checkout Session
 *   GET    /api/subscription/checkout/:id    status for the success page
 *   GET    /api/subscription/transactions    this vendor's own payments
 *   POST   /api/webhooks/stripe             signature-verified webhook
 *
 * The frontend success redirect is never trusted: the plan is only upgraded
 * after Stripe signs a `checkout.session.completed` webhook event.
 */
const PREMIUM_DAYS = 30
const MILLIS_PER_DAY = 24 * 60 * 60 * 1000

let stripeClient = null

/** Returns null while the Stripe key is missing or still a placeholder. */
function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key || key.includes("REPLACE_ME")) return null

  if (!stripeClient) stripeClient = new Stripe(key)
  return stripeClient
}

function clientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/+$/, "")
}

function premiumAmount() {
  return Number.parseInt(process.env.STRIPE_AMOUNT ?? "4900", 10) || 4900
}

function premiumCurrency() {
  return (process.env.STRIPE_CURRENCY || "usd").toLowerCase()
}

/* -------------------------------------------------------------------------- */
/* Vendor routes                                                               */
/* -------------------------------------------------------------------------- */

const router = Router()

router.use(requireAuth)

/** POST /api/subscription/checkout — vendor only, always for the caller. */
router.post("/checkout", requireRole("vendor"), async (req, res) => {
  const stripe = getStripe()

  if (!stripe) {
    return res.status(503).json({
      error: "Payments are not configured yet (STRIPE_SECRET_KEY missing).",
    })
  }

  if (
    req.user.subscriptionPlan === "premium" &&
    (!req.user.subscriptionExpiresAt ||
      req.user.subscriptionExpiresAt.getTime() > Date.now())
  ) {
    return res
      .status(400)
      .json({ error: "Your Premium plan is already active." })
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: premiumCurrency(),
            unit_amount: premiumAmount(),
            product_data: {
              name: "PizzaHub Premium",
              description: `${PREMIUM_DAYS} days of unlimited menu items, the Premium badge and featured placement.`,
            },
          },
        },
      ],
      // The vendor identity comes from the signed-in user, never the body.
      client_reference_id: req.user.id,
      customer_email: req.user.email || undefined,
      metadata: { vendorId: req.user.id, plan: "premium" },
      success_url: `${clientUrl()}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientUrl()}/payment/cancel`,
    })

    res.json({ url: session.url, sessionId: session.id })
  } catch (error) {
    console.error("Stripe checkout failed:", error)
    res
      .status(500)
      .json({ error: "We could not start the payment. Please try again." })
  }
})

/** GET /api/subscription/checkout/:sessionId — read-only status check. */
router.get("/checkout/:sessionId", async (req, res) => {
  const stripe = getStripe()

  if (!stripe) {
    return res.status(503).json({ error: "Payments are not configured yet." })
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(
      req.params.sessionId
    )

    if (session.client_reference_id !== req.user.id) {
      return res
        .status(403)
        .json({ error: "That payment session belongs to another vendor." })
    }

    const record = await collection(TRANSACTIONS).findOne({
      stripeSessionId: session.id,
    })

    res.json({
      sessionId: session.id,
      paymentStatus: session.payment_status,
      status: session.status,
      amount: session.amount_total,
      currency: session.currency,
      plan: "premium",
      record: record ? toTransaction(record) : null,
    })
  } catch (error) {
    console.error("Stripe session lookup failed:", error)
    res.status(500).json({ error: "We could not verify that payment." })
  }
})

/** GET /api/subscription/transactions — this vendor's payment history. */
router.get("/transactions", requireRole("vendor"), async (req, res) => {
  const docs = await collection(TRANSACTIONS)
    .find({ vendorId: req.user.id })
    .sort({ createdAt: -1, _id: -1 })
    .limit(50)
    .toArray()

  res.json({ transactions: docs.map(toTransaction).filter(Boolean) })
})

/**
 * GET /api/subscription — plan usage.
 *
 * Without `vendorId` a vendor sees their own plan; with `vendorId` only an
 * admin may read somebody else's plan (used when approving menu items).
 */
router.get("/", async (req, res) => {
  const requestedVendorId = readString(req.query.vendorId, 64)
  const targetId = requestedVendorId || req.user.id
  const isSelf = targetId === req.user.id

  if (!isSelf && req.user.role !== "admin") {
    return res
      .status(403)
      .json({ error: "You do not have permission to view that plan." })
  }

  let plan = req.user.subscriptionPlan
  let expiresAt = req.user.subscriptionExpiresAt

  if (!isSelf) {
    const target = await collection(USERS).findOne(userIdFilter(targetId))

    if (!target) return res.status(404).json({ error: "Vendor not found." })

    plan = target.subscriptionPlan === "premium" ? "premium" : "free"
    expiresAt = target.subscriptionExpiresAt
      ? new Date(target.subscriptionExpiresAt)
      : null

    if (expiresAt && expiresAt.getTime() < Date.now()) {
      plan = "free"
      expiresAt = null
    }
  }

  const activeCount = await checkCanAddItem(targetId, plan)

  res.json({
    plan,
    expiresAt: expiresAt || null,
    activeItems: activeCount.activeCount,
    activeLimit: plan === "premium" ? null : FREE_ACTIVE_ITEM_LIMIT,
    freeLimit: FREE_ACTIVE_ITEM_LIMIT,
    amount: premiumAmount(),
    currency: premiumCurrency(),
    premiumDays: PREMIUM_DAYS,
    configured: Boolean(getStripe()),
  })
})

/* -------------------------------------------------------------------------- */
/* Webhook — registered before express.json() so the body stays raw            */
/* -------------------------------------------------------------------------- */

export async function stripeWebhookHandler(req, res) {
  const stripe = getStripe()
  const secret = process.env.STRIPE_WEBHOOK_SECRET

  if (!stripe || !secret || secret.includes("REPLACE_ME")) {
    return res
      .status(503)
      .json({ error: "Stripe webhooks are not configured yet." })
  }

  let event

  try {
    // Signature check is what makes this endpoint trustworthy.
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      secret
    )
  } catch (error) {
    console.error("Stripe webhook signature verification failed:", error.message)
    return res.status(400).send(`Webhook Error: ${error.message}`)
  }

  try {
    if (event.type === "checkout.session.completed") {
      await activatePremium(event.data.object)
    } else if (event.type === "checkout.session.expired") {
      await recordTransaction(event.data.object, "expired")
    }

    res.json({ received: true })
  } catch (error) {
    console.error("Stripe webhook handling failed:", error)
    res.status(500).json({ error: "Webhook handler failed." })
  }
}

/**
 * Runs only for a Stripe-signed, paid checkout session. Safe to run twice —
 * the transaction insert is idempotent on `stripeSessionId`.
 */
async function activatePremium(session) {
  if (session.payment_status !== "paid") {
    await recordTransaction(session, "pending")
    return
  }

  const created = await recordTransaction(session, "succeeded")
  if (!created) return // Already handled by an earlier webhook delivery.

  const vendorId = session.client_reference_id || session.metadata?.vendorId
  if (!vendorId) return

  const user = await collection(USERS).findOne(userIdFilter(vendorId))
  if (!user) return

  const currentExpiry = user.subscriptionExpiresAt
    ? new Date(user.subscriptionExpiresAt).getTime()
    : 0
  const base = Math.max(Date.now(), currentExpiry)
  const expiresAt = new Date(base + PREMIUM_DAYS * MILLIS_PER_DAY)

  await collection(USERS).updateOne(
    userIdFilter(vendorId),
    {
      $set: {
        subscriptionPlan: "premium",
        subscriptionExpiresAt: expiresAt,
        updatedAt: new Date(),
      },
    }
  )

  console.log(
    `Premium activated for vendor ${vendorId} until ${expiresAt.toISOString()}`
  )
}

/** Returns true when this webhook created the row (false = already recorded). */
async function recordTransaction(session, status) {
  const vendorId = session.client_reference_id || session.metadata?.vendorId
  if (!vendorId) return false

  const transactions = collection(TRANSACTIONS)
  const existing = await transactions.findOne({
    stripeSessionId: session.id,
  })

  if (existing) {
    if (existing.status !== status && status !== "expired") {
      await transactions.updateOne(
        { _id: existing._id },
        { $set: { status } }
      )
    }
    return false
  }

  const user = await collection(USERS).findOne(userIdFilter(vendorId))

  await transactions.insertOne({
    vendorId: String(vendorId),
    vendorName: user?.name || "",
    vendorEmail: user?.email || "",
    plan: "premium",
    // Stripe reports the smallest currency unit: 4900 = $49.00.
    amount: session.amount_total ?? 0,
    currency: session.currency || premiumCurrency(),
    stripeSessionId: session.id,
    stripeSubscriptionId:
      typeof session.subscription === "string" ? session.subscription : null,
    status,
    createdAt: new Date(),
  })

  return true
}

export default router
