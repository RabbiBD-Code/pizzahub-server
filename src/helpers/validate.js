/**
 * Tiny request helpers. Everything the API accepts from the client goes
 * through these so route handlers stay readable.
 */

export function readString(value, maxLength = 500) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : ""
}

export function readInt(value) {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : null
}

export function readBoolean(value) {
  if (value === true || value === "true") return true
  if (value === false || value === "false") return false
  return null
}

export function firstError(errors) {
  return Object.values(errors)[0] || "Validation failed."
}

/** Turns `{ name: "…" }` into the single 400 response the client expects. */
export function validationError(res, errors) {
  return res
    .status(400)
    .json({ error: "Validation failed.", errors, message: firstError(errors) })
}
