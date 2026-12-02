import jwt from "jsonwebtoken"

import { USERS, collection } from "../db.js"
import { userIdFilter } from "../helpers/ids.js"

/**
 * JWT + role middleware.
 *
 * Flow:
 *   1. Next.js signs a JWT only after Better Auth has verified the session
 *      cookie (client file: app/api/session-token/route.ts).
 *   2. The browser sends it as `Authorization: Bearer <token>`.
 *   3. We check the signature and the expiry.
 *   4. The user document is re-read from MongoDB, so a changed role, a block
 *      or an expired subscription always takes effect immediately. The token
 *      proves *who* you are — never *what* you are allowed to do.
 *   5. `requireRole(...)` guards individual routes: 401 when signed out,
 *      403 when the role is wrong.
 */

function readToken(req) {
  const header = req.headers.authorization || ""
  if (header.startsWith("Bearer ")) return header.slice(7).trim()
  return null
}

function toPublicUser(user) {
  return {
    id: user._id.toString(),
    name: user.name || "",
    email: user.email || "",
    image: user.image || "",
    role: user.role || "customer",
    isBlocked: user.isBlocked === true,
    businessName: user.businessName || "",
    subscriptionPlan: user.subscriptionPlan === "premium" ? "premium" : "free",
    subscriptionExpiresAt: user.subscriptionExpiresAt
      ? new Date(user.subscriptionExpiresAt)
      : null,
    emailVerified: user.emailVerified === true,
    createdAt: user.createdAt ? new Date(user.createdAt).toISOString() : null,
  }
}

/** Verifies the bearer token and attaches `req.user` when it is valid. */
async function loadUser(req) {
  const token = readToken(req)
  if (!token) return null

  let payload
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET)
  } catch {
    return { invalidToken: true }
  }

  const user = await collection(USERS).findOne(userIdFilter(payload.sub))
  if (!user) return { invalidToken: true }
  if (user.isBlocked) return { blocked: true }

  await downgradeExpiredSubscription(user)
  return { user: toPublicUser(user) }
}

/**
 * Attaches `req.user` when a valid token is present and never rejects the
 * request — used by public routes that behave differently when signed in.
 */
export async function optionalAuth(req, _res, next) {
  try {
    const result = await loadUser(req)
    if (result?.user) req.user = result.user
    next()
  } catch (error) {
    next(error)
  }
}

/** Rejects missing, expired or forged tokens with 401. */
export async function requireAuth(req, res, next) {
  try {
    const result = await loadUser(req)

    if (!result) {
      return res.status(401).json({ error: "You must be signed in to do that." })
    }
    if (result.invalidToken) {
      return res
        .status(401)
        .json({ error: "Your session has expired. Please sign in again." })
    }
    if (result.blocked) {
      return res
        .status(403)
        .json({ error: "Your account has been blocked by an administrator." })
    }

    req.user = result.user
    next()
  } catch (error) {
    next(error)
  }
}

/** Role guard — runs after `requireAuth`. */
export function requireRole(...roles) {
  return function roleGuard(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: "You must be signed in." })
    }
    if (!roles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ error: "You do not have permission to do that." })
    }
    next()
  }
}

/**
 * Premium lasts 30 days. Instead of a background job, any authenticated
 * request quietly drops an expired plan back to "free".
 */
async function downgradeExpiredSubscription(user) {
  if (user.subscriptionPlan !== "premium") return

  const expiresAt = user.subscriptionExpiresAt
    ? new Date(user.subscriptionExpiresAt)
    : null

  if (expiresAt && expiresAt.getTime() < Date.now()) {
    await collection(USERS).updateOne(
      { _id: user._id },
      {
        $set: { subscriptionPlan: "free" },
        $unset: { subscriptionExpiresAt: "" },
      }
    )
    user.subscriptionPlan = "free"
    user.subscriptionExpiresAt = null
  }
}
