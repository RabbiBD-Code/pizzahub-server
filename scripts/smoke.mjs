import jwt from "jsonwebtoken"
import { MongoClient, ObjectId } from "mongodb"
import { readFileSync } from "node:fs"

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split(/\r?\n/)
    .filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
)

const API = "http://localhost:5000"
const secret = env.JWT_SECRET

const client = new MongoClient(env.MONGODB_URI)
await client.connect()
const db = client.db(env.MONGODB_DB || "pizzahubdb")

const vendor = await db.collection("user").findOne({ role: "vendor" })
const customer = await db.collection("user").findOne({
  $or: [{ role: "customer" }, { role: { $exists: false } }],
})
const admin = await db.collection("user").findOne({ role: "admin" })

const token = (u) => jwt.sign({ sub: u._id.toString(), role: u.role }, secret, { expiresIn: "1h" })
const auth = (t) => ({ Authorization: `Bearer ${t}` })
const json = (t) => ({ "Content-Type": "application/json", ...auth(t) })

const V = token(vendor)
const C = token(customer)
const A = token(admin)

let failures = 0
async function check(label, path, opts = {}, expect = 200) {
  const res = await fetch(API + path, opts)
  const body = await res.json().catch(() => null)
  const ok = res.status === expect
  if (!ok) failures++
  console.log(
    `${ok ? "PASS" : "FAIL"} ${res.status} (want ${expect}) ${label}` +
      (ok ? "" : ` -> ${JSON.stringify(body).slice(0, 200)}`)
  )
  return body
}

/**
 * For endpoints whose answer depends on whether the Stripe keys are still
 * placeholders: 503 while they are, a real status once they are configured.
 */
async function checkEither(label, path, opts, expects) {
  const res = await fetch(API + path, opts)
  const body = await res.json().catch(() => null)
  const ok = expects.includes(res.status)
  if (!ok) failures++
  console.log(
    `${ok ? "PASS" : "FAIL"} ${res.status} (want ${expects.join(" or ")}) ${label}` +
      (ok ? "" : ` -> ${JSON.stringify(body).slice(0, 200)}`)
  )
  return body
}

console.log("== public ==")
await check("health", "/api/health")
await check("menu search", "/api/menu?search=pizza&sort=price-asc")
await check("menu location", "/api/menu?location=dhaka")
await check("bad category 400", "/api/menu?category=nope", {}, 400)
await check("categories", "/api/menu/categories")

// The browse page asks for everything at once, so this must never paginate.
const everything = await check("menu pageSize=all", "/api/menu?pageSize=all")
const gotEverything =
  everything.pageCount === 1 && everything.items.length === everything.total
if (!gotEverything) failures++
console.log(
  `${gotEverything ? "PASS" : "FAIL"} pageSize=all returns every item in one page ` +
    `(items=${everything.items.length} total=${everything.total} pageCount=${everything.pageCount})`
)

const publicItem = await db
  .collection("menuItems")
  .findOne({ isApproved: true, isActive: true })
await check("item detail", `/api/menu/${publicItem._id}`)
await check("missing item 400", "/api/menu/not-an-id", {}, 404)

console.log("\n== auth / roles ==")
await check("no token 401", "/api/orders", {}, 401)
await check("bad token 401", "/api/orders", { headers: auth("a.b.c") }, 401)
await check("customer forbidden 403", "/api/vendor", { headers: json(C) }, 403)
await check("vendor forbidden 403", "/api/admin/stats", { headers: json(V) }, 403)
await check("customer blocked endpoint", "/api/vendor/menu", { headers: json(C) }, 403)

console.log("\n== vendor ==")
await check("vendor overview", "/api/vendor", { headers: json(V) })
await check("vendor menu", "/api/vendor/menu", { headers: json(V) })
await check("vendor stats", "/api/vendor/menu/stats", { headers: json(V) })
await check("vendor orders", "/api/vendor/orders", { headers: json(V) })
await check("vendor orders stats", "/api/vendor/orders/stats", { headers: json(V) })
await check("vendor subscription", "/api/subscription", { headers: json(V) })

const created = await check(
  "create item (valid)",
  "/api/vendor/menu",
  {
    method: "POST",
    headers: json(V),
    body: JSON.stringify({
      name: "Smoke Test Pizza",
      category: "classic",
      description: "A temporary pizza created by the API smoke test.",
      price: 599,
      location: "Dhanmondi, Dhaka",
      image: "/images/hero-pizza.jpg",
    }),
  },
  201
)
const createdId = created?.item?.id

await check(
  "create item (invalid 400)",
  "/api/vendor/menu",
  {
    method: "POST",
    headers: json(V),
    body: JSON.stringify({ name: "x", category: "nope", price: -3 }),
  },
  400
)

await check(
  "update own item",
  `/api/vendor/menu/${createdId}`,
  {
    method: "PATCH",
    headers: json(V),
    body: JSON.stringify({ price: 649, isActive: false }),
  }
)

// Ownership: pretend another vendor tries to edit it.
const otherVendor = await db.collection("user").findOne({
  role: "vendor",
  _id: { $ne: vendor._id },
})
if (otherVendor) {
  await check(
    "other vendor forbidden 403",
    `/api/vendor/menu/${createdId}`,
    {
      method: "PATCH",
      headers: json(token(otherVendor)),
      body: JSON.stringify({ price: 1 }),
    },
    403
  )
}

await check(
  "delete own item",
  `/api/vendor/menu/${createdId}`,
  { method: "DELETE", headers: json(V) }
)
await check(
  "delete again 404",
  `/api/vendor/menu/${createdId}`,
  { method: "DELETE", headers: json(V) },
  404
)

console.log("\n== customer orders ==")
const orderable = await db
  .collection("menuItems")
  .findOne({ isApproved: true, isActive: true, vendorId: { $ne: customer._id.toString() } })

const tomorrow = new Date(Date.now() + 86400000 * (3 + Math.floor(Math.random() * 200)))
  .toISOString()
  .slice(0, 10)
const address = "Smoke test address, Dhanmondi, Dhaka"

const order = await check(
  "place order",
  "/api/orders",
  {
    method: "POST",
    headers: json(C),
    body: JSON.stringify({
      itemId: orderable._id.toString(),
      deliveryDate: tomorrow,
      deliveryAddress: address,
      message: "Extra napkins please",
    }),
  },
  201
)

const orderVendor = await db
  .collection("user")
  .findOne({ _id: new ObjectId(order.order.vendorId) })
const OV = token(orderVendor)

await check(
  "duplicate order 409",
  "/api/orders",
  {
    method: "POST",
    headers: json(C),
    body: JSON.stringify({
      itemId: orderable._id.toString(),
      deliveryDate: tomorrow,
      deliveryAddress: address,
    }),
  },
  409
)

await check(
  "past date 400",
  "/api/orders",
  {
    method: "POST",
    headers: json(C),
    body: JSON.stringify({
      itemId: orderable._id.toString(),
      deliveryDate: "2020-01-01",
      deliveryAddress: address,
    }),
  },
  400
)

const ownItem = await db
  .collection("menuItems")
  .findOne({ vendorId: customer._id.toString() })
if (ownItem) {
  await check(
    "order own item 403",
    "/api/orders",
    {
      method: "POST",
      headers: json(C),
      body: JSON.stringify({
        itemId: ownItem._id.toString(),
        deliveryDate: tomorrow,
        deliveryAddress: address,
      }),
    },
    403
  )
}

await check("my orders", "/api/orders", { headers: json(C) })
await check("my order stats", "/api/orders/stats", { headers: json(C) })
await check("order detail (owner)", `/api/orders/${order.order.id}`, { headers: json(C) })
await check(
  "vendor sees own order",
  `/api/orders/${order.order.id}`,
  { headers: json(OV) }
)
const otherCustomer = await db.collection("user").findOne({
  _id: { $ne: customer._id },
  role: { $nin: ["admin", "vendor"] },
})
await check(
  "unrelated customer 403",
  `/api/orders/${order.order.id}`,
  { headers: json(token(otherCustomer)) },
  403
)

console.log("\n== vendor accept / reject ==")
await check(
  "vendor accepts order",
  `/api/vendor/orders/${order.order.id}`,
  { method: "PATCH", headers: json(OV), body: JSON.stringify({ action: "accept" }) }
)
await check(
  "accept twice 409",
  `/api/vendor/orders/${order.order.id}`,
  { method: "PATCH", headers: json(OV), body: JSON.stringify({ action: "accept" }) },
  409
)
await check(
  "customer cannot cancel accepted 409",
  `/api/orders/${order.order.id}/cancel`,
  { method: "PATCH", headers: json(C) },
  409
)

const cancelDate = new Date(Date.now() + 86400000 * 400).toISOString().slice(0, 10)
const secondOrder = await check(
  "second order for cancel test",
  "/api/orders",
  {
    method: "POST",
    headers: json(C),
    body: JSON.stringify({
      itemId: orderable._id.toString(),
      deliveryDate: cancelDate,
      deliveryAddress: address,
    }),
  },
  201
)
await check(
  "cancel own pending order",
  `/api/orders/${secondOrder.order.id}/cancel`,
  { method: "PATCH", headers: json(C) }
)
await check(
  "cancel twice 409",
  `/api/orders/${secondOrder.order.id}/cancel`,
  { method: "PATCH", headers: json(C) },
  409
)

console.log("\n== admin ==")
await check("admin stats", "/api/admin/stats", { headers: json(A) })
await check("admin users", "/api/admin/users?q=a&pageSize=3", { headers: json(A) })
await check("admin menu", "/api/admin/menu?pageSize=3", { headers: json(A) })
await check("admin vendors list", "/api/admin/menu/vendors", { headers: json(A) })
await check("admin transactions", "/api/admin/transactions", { headers: json(A) })

const blockTarget = await db
  .collection("user")
  .findOne({ role: "customer", _id: { $ne: customer._id } })
if (blockTarget) {
  await check(
    "block user",
    `/api/admin/users/${blockTarget._id}`,
    { method: "PATCH", headers: json(A), body: JSON.stringify({ isBlocked: true }) }
  )
  await check(
    "blocked user 403",
    "/api/orders",
    { headers: json(token(blockTarget)) },
    403
  )
  await check(
    "unblock user",
    `/api/admin/users/${blockTarget._id}`,
    { method: "PATCH", headers: json(A), body: JSON.stringify({ isBlocked: false }) }
  )
}
await check(
  "admin cannot block self 400",
  `/api/admin/users/${admin._id}`,
  { method: "PATCH", headers: json(A), body: JSON.stringify({ isBlocked: true }) },
  400
)

console.log("\n== profile ==")
await check("profile", "/api/profile", { headers: json(C) })
await check(
  "update name",
  "/api/profile",
  {
    method: "PATCH",
    headers: json(C),
    body: JSON.stringify({ name: customer.name || "Test User" }),
  }
)
await check(
  "empty name 400",
  "/api/profile",
  { method: "PATCH", headers: json(C), body: JSON.stringify({ name: "" }) },
  400
)

console.log("\n== stripe ==")
// 503 while STRIPE_SECRET_KEY is still a placeholder; once it is real the
// answer depends on the vendor's plan (400 = already premium, 200 = a new
// Checkout Session). Either way the route must answer instead of crashing.
await checkEither(
  "checkout answers without crashing",
  "/api/subscription/checkout",
  { method: "POST", headers: json(V), body: "{}" },
  [400, 200, 503]
)
// 503 while STRIPE_WEBHOOK_SECRET is a placeholder; 400 once it is real and
// the unsigned payload fails signature verification. Never 200.
await checkEither(
  "webhook rejects an unsigned payload",
  "/api/webhooks/stripe",
  { method: "POST", body: "{}" },
  [400, 503]
)

// Remove the orders this test created so the demo data stays clean.
await db.collection("orders").deleteMany({ deliveryAddress: address })

await client.close()
console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`)
process.exit(failures === 0 ? 0 : 1)
