import { Router } from "express"

import { requireAuth } from "../middleware/auth.js"
import { readString } from "../helpers/validate.js"
import { safeImageName, uploadBase64ToImgBB } from "../helpers/imgbb.js"

/**
 * POST /api/upload/image
 * Body: { image: "<base64>" , fileName?: "<original name>" }
 * Response: { url: "https://i.ibb.co/…" }
 *
 * The ImgBB key lives only on this server, so the browser never sees it.
 */
const router = Router()

router.post("/image", requireAuth, async (req, res) => {
  const image = typeof req.body?.image === "string" ? req.body.image.trim() : ""

  if (!image) {
    return res.status(400).json({ error: "Choose an image to upload." })
  }

  try {
    const url = await uploadBase64ToImgBB(
      image,
      safeImageName(readString(req.body?.fileName, 60))
    )

    res.status(201).json({ url })
  } catch (error) {
    res.status(400).json({ error: error.message })
  }
})

export default router
