import "dotenv/config"

import cors from "cors"
import express from "express"

import { closeDatabase, connectToDatabase } from "./src/db.js"
import { errorHandler, notFound } from "./src/middleware/error.js"
import adminRoutes from "./src/routes/admin.routes.js"
import menuRoutes from "./src/routes/menu.routes.js"
import orderRoutes from "./src/routes/order.routes.js"
import profileRoutes from "./src/routes/profile.routes.js"
import subscriptionRoutes, {
  stripeWebhookHandler,
} from "./src/routes/payment.routes.js"
import uploadRoutes from "./src/routes/upload.routes.js"
import vendorRoutes from "./src/routes/vendor.routes.js"

/**
 * PizzaHub API — Express entry point.
 *
 * Route map:
 *   GET   /api/health
 *   /api/menu         public menu, item detail, reviews
 *   /api/vendor       menu CRUD + incoming orders (vendor role)
 *   /api/orders       place, list and cancel orders (signed in)
 *   /api/admin        users, menu review, transactions (admin role)
 *   /api/subscription Stripe Checkout for the Premium plan
 *   /api/profile      own profile
 *   /api/upload       ImgBB image uploads
 *   POST  /api/webhooks/stripe   raw-body Stripe webhook
 */
const app = express()
const PORT = Number.parseInt(process.env.PORT ?? "5000", 10)

const corsOrigins = (process.env.CORS_ORIGIN || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)

/**
 * Stripe signs the exact bytes it sent. The Vercel Node runtime can hand
 * Express an already-parsed JSON body, so normalise it back to a Buffer
 * before body-parser runs — otherwise `express.raw()` has nothing to read.
 */
function stripeRawBody(req, _res, next) {
  if (!Buffer.isBuffer(req.body) && req.body && typeof req.body === "object") {
    req.body = Buffer.from(JSON.stringify(req.body))
    req._body = true
  }
  next()
}

app.use(
  cors({
    origin: corsOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
)

// Registered before anything that needs MongoDB, so health checks keep
// answering even when the database is unreachable.
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "pizzahub-api",
    time: new Date().toISOString(),
  })
})

// Friendly landing page so opening the deployment URL in a browser does not
// look like a broken 404.
app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "pizzahub-api",
    time: new Date().toISOString(),
    endpoints: {
      health: "GET /api/health",
      menu: "GET /api/menu, GET /api/menu/:slug",
      orders: "POST /api/orders, GET /api/orders",
      vendor: "/api/vendor",
      admin: "/api/admin",
      profile: "GET /api/profile",
      subscription: "/api/subscription",
      upload: "POST /api/upload",
      stripeWebhook: "POST /api/webhooks/stripe",
    },
  })
})

// On Vercel there is no start-up phase, so the connection is opened lazily on
// the first request. `connectToDatabase()` is memoised, warm instances reuse
// the existing client.
app.use((_req, _res, next) => {
  connectToDatabase().then(() => next(), next)
})

// The Stripe webhook needs the exact raw bytes to check the signature, so it
// is registered BEFORE express.json().
app.post(
  "/api/webhooks/stripe",
  stripeRawBody,
  express.raw({ type: "application/json" }),
  stripeWebhookHandler
)

// 10 MB so menu images can travel as base64 in the request body.
// Heads up: Vercel caps request bodies at 4.5 MB, so images sent this way must
// stay well under that (or go straight to ImgBB from the client).
app.use(express.json({ limit: "10mb" }))

app.use("/api/menu", menuRoutes)
app.use("/api/upload", uploadRoutes)
app.use("/api/vendor", vendorRoutes)
app.use("/api/orders", orderRoutes)
app.use("/api/admin", adminRoutes)
app.use("/api/profile", profileRoutes)
app.use("/api/subscription", subscriptionRoutes)

app.use(notFound)
app.use(errorHandler)

async function start() {
  try {
    await connectToDatabase()
  } catch (error) {
    console.error("Could not connect to MongoDB:", error.message)
    process.exit(1)
  }

  const server = app.listen(PORT, () => {
    console.log(`PizzaHub API listening on http://localhost:${PORT}`)
    console.log(`CORS allowed origin(s): ${corsOrigins.join(", ")}`)
  })

  const shutdown = async (signal) => {
    console.log(`\n${signal} received — shutting down…`)
    server.close(async () => {
      await closeDatabase()
      process.exit(0)
    })
  }

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => shutdown(signal))
  }
}

/**
 * Vercel imports the app below and serves it as a single function — there is
 * no long-lived process there, so the listener and the shutdown handlers only
 * run when the API is started locally (`npm start` / `npm run dev`).
 */
export default app

if (!process.env.VERCEL) {
  start()
}
