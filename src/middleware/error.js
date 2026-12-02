/**
 * Error handling.
 *
 * Express 5 forwards rejected promises from async routes straight to the
 * error middleware, so every route can simply `throw` (or `next(err)`).
 */

export function notFound(_req, res) {
  res.status(404).json({ error: "Endpoint not found." })
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, _req, res, _next) {
  // Malformed JSON body from the client.
  if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
    return res.status(400).json({ error: "Invalid JSON body." })
  }

  if (err?.type === "entity.too.large") {
    return res
      .status(413)
      .json({ error: "That request is too large. Keep images under 6 MB." })
  }

  console.error("Unhandled API error:", err)
  res.status(500).json({ error: "Something went wrong on the server." })
}
