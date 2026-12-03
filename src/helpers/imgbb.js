/**
 * ImgBB uploads happen on the server so the API key never reaches the browser.
 * The client sends the file as base64 (`POST /api/upload/image`), or includes
 * `imageBase64` directly when creating a menu item.
 */

const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const UPLOAD_TIMEOUT_MS = 60_000

export function stripDataUrlPrefix(value) {
  const match = /^data:image\/[a-z+.-]+;base64,(.+)$/i.exec(String(value))
  return match ? match[1] : String(value)
}

export function estimateBase64Bytes(base64) {
  // base64 expands 3 bytes into 4 characters (ignoring padding).
  return Math.floor((String(base64).length * 3) / 4)
}

export async function uploadBase64ToImgBB(base64, name = "") {
  const apiKey = process.env.IMGBB_API_KEY

  if (!apiKey) {
    throw new Error("Image uploads are not configured (IMGBB_API_KEY).")
  }

  const image = stripDataUrlPrefix(base64)

  if (!image) throw new Error("Choose an image to upload.")
  if (estimateBase64Bytes(image) > MAX_IMAGE_BYTES) {
    throw new Error("Images must be 6 MB or smaller.")
  }

  const body = new FormData()
  body.set("image", image)
  if (name) body.set("name", name)

  let response

  try {
    response = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`,
      { method: "POST", body, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) }
    )
  } catch {
    throw new Error(
      "The image host did not respond in time. Please try again."
    )
  }

  const payload = await response.json().catch(() => null)
  const url = payload?.data?.url || payload?.data?.display_url

  if (!response.ok || !payload?.success || !url) {
    const hostMessage = payload?.error?.message || ""

    // The key itself is wrong (or expired) — tell the operator exactly that
    // instead of echoing a cryptic message back to the customer.
    if (response.status === 400 && hostMessage.toLowerCase().includes("key")) {
      throw new Error(
        "Image uploads are not working: IMGBB_API_KEY is missing or invalid. " +
          "Replace it in .env with a valid key from https://api.imgbb.com/ " +
          "and restart the server."
      )
    }

    if (response.status === 429) {
      throw new Error(
        "Image uploads are temporarily rate limited. Please try again shortly."
      )
    }

    throw new Error(hostMessage || "The image could not be uploaded.")
  }

  return url
}

export function safeImageName(fileName = "") {
  return `pizzahub-${Date.now()}-${String(fileName).replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 40)}`
}
