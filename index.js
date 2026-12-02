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

app.use(
  cors({
    origin: corsOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
)

// The Stripe webhook needs the exact raw bytes to check the signature, so it
// is registered BEFORE express.json().
app.post(
  "/api/webhooks/stripe",
  express.raw({ type: "application/json" }),
  stripeWebhookHandler
)

// 10 MB so menu images can travel as base64 in the request body.
app.use(express.json({ limit: "10mb" }))

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "pizzahub-api",
    time: new Date().toISOString(),
  })
})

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

start()
