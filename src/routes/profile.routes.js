import { Router } from "express"

import { USERS, collection } from "../db.js"
import { requireAuth } from "../middleware/auth.js"
import { userIdFilter } from "../helpers/ids.js"
import { readString, validationError } from "../helpers/validate.js"
import { safeImageName, uploadBase64ToImgBB } from "../helpers/imgbb.js"

/**
 * Profile API.
 *
 * Only `name`, `image` and (for vendors) `businessName` are editable.
 * `role`, `isBlocked` and `subscriptionPlan` are server-owned: they are
 * simply never read from the request body.
 */
const router = Router()

router.use(requireAuth)

function toProfile(user) {
  return {
    id: user._id.toString(),
    name: user.name || "",
    email: user.email || "",
    image: user.image || "",
    role: user.role || "customer",
    isBlocked: user.isBlocked === true,
    businessName: user.businessName || "",
    phone: user.phone || "",
    address: user.address || "",
    subscriptionPlan: user.subscriptionPlan === "premium" ? "premium" : "free",
    subscriptionExpiresAt: user.subscriptionExpiresAt
      ? new Date(user.subscriptionExpiresAt).toISOString()
      : null,
    emailVerified: user.emailVerified === true,
    createdAt: user.createdAt ? new Date(user.createdAt).toISOString() : null,
  }
}

/** GET /api/profile */
router.get("/", async (req, res) => {
  const user = await collection(USERS).findOne(userIdFilter(req.user.id))
  if (!user) return res.status(404).json({ error: "Account not found." })

  res.json({ user: toProfile(user) })
})

/** PATCH /api/profile — Body: { name?, image?, imageBase64?, businessName?, phone?, address? } */
router.patch("/", async (req, res) => {
  const body = req.body ?? {}
  const user = await collection(USERS).findOne(userIdFilter(req.user.id))
  if (!user) return res.status(404).json({ error: "Account not found." })

  const patch = {}
  const errors = {}

  if (body.name !== undefined) {
    const name = readString(body.name, 80)
    if (name.length < 2 || name.length > 80) {
      errors.name = "Enter a name between 2 and 80 characters."
    } else {
      patch.name = name
    }
  }

  if (body.businessName !== undefined) {
    const businessName = readString(body.businessName, 120)
    if (businessName.length > 120) {
      errors.businessName = "Keep the restaurant name under 120 characters."
    } else {
      patch.businessName = businessName
    }
  }

  if (body.phone !== undefined) patch.phone = readString(body.phone, 30)
  if (body.address !== undefined) patch.address = readString(body.address, 300)

  if (Object.keys(errors).length > 0) return validationError(res, errors)

  if (typeof body.imageBase64 === "string" && body.imageBase64) {
    try {
      patch.image = await uploadBase64ToImgBB(
        body.imageBase64,
        safeImageName("avatar.png")
      )
    } catch (error) {
      return res.status(400).json({ error: error.message })
    }
  } else if (typeof body.image === "string") {
    patch.image = readString(body.image, 500)
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: "Nothing to update." })
  }

  patch.updatedAt = new Date()

  await collection(USERS).updateOne(
    userIdFilter(req.user.id),
    { $set: patch },
    { runValidators: false }
  )

  const updated = await collection(USERS).findOne(userIdFilter(req.user.id))

  res.json({ user: toProfile(updated), message: "Your profile was updated." })
})

export default router
