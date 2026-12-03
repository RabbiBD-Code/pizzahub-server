# PizzaHub Server

The **Express + MongoDB API** behind the PizzaHub ordering platform. It owns
everything that must be trusted: menu data, orders, admin tools, plan limits
and the Stripe Premium subscription flow.

The Next.js client (`pizzahub-client`) only signs in with Better Auth and then
talks to this API with a bearer JWT — it never touches MongoDB directly.

---

## Features

- **JWT authentication** — a signed token identifies the caller; the user
  document is re-read from MongoDB on every request, so role, block state and
  plan changes apply immediately.
- **Role-based authorization** — `requireAuth` (401) + `requireRole` (403)
  middleware on every protected route.
- **Menu API** — public search / filter / sort / pagination, vendor CRUD with
  ownership checks, admin review queue.
- **Orders** — creation rules (approved items only, no self-orders, no
  duplicates for the same item + delivery date), vendor accept/reject once,
  customer cancellation of pending orders, and a status timeline.
- **Free plan limit** — 3 active menu items for free vendors, enforced on
  create, re-activation and admin approval.
- **Stripe Checkout** — Premium upgrade for vendors, activated **only** after a
  signature-verified `checkout.session.completed` webhook. The transaction log
  is write-once and read-only for admins.
- **ImgBB uploads** — the image API key stays on this server.
- **Profile API** — name / avatar / restaurant fields only; `role`,
  `isBlocked` and `subscriptionPlan` are never read from the request body.

---

## Tech stack

| Concern | Package |
| --- | --- |
| HTTP server | `express` (v5) |
| CORS | `cors` |
| Database | `mongodb` |
| JWT | `jsonwebtoken` |
| Payments | `stripe` |
| Config | `dotenv` |

---

## Getting started

```bash
# 1. install dependencies
npm install

# 2. create your environment file (never commit it)
cp .env.example .env
#    ...fill in MONGODB_URI, JWT_SECRET, STRIPE_* and IMGBB_API_KEY

# 3. run it
npm run dev          # hot reload on http://localhost:5000
npm start            # production

# 4. (optional) run the API smoke test while the server is running
npm run smoke
```

`npm run dev` / `npm run smoke` assume the server is already listening; the
smoke test talks to `http://localhost:5000`.

---

## Environment variables

`.env` is gitignored — **never commit it**.

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` | no | API port (default `5000`) |
| `MONGODB_URI` | yes | MongoDB connection string (database `pizzahubdb`) |
| `MONGODB_DB` | no | Database name, default `pizzahubdb` |
| `CORS_ORIGIN` | yes | Allowed origin(s) of the Next.js app, comma separated |
| `CLIENT_URL` | yes | Public URL of the client, used for Stripe redirects |
| `JWT_SECRET` | yes | Shared secret that signs/verifies API bearer tokens |
| `JWT_EXPIRES_IN` | no | Token lifetime, default `7d` |
| `STRIPE_SECRET_KEY` | for payments | Stripe secret key (`sk_test_…`) |
| `STRIPE_WEBHOOK_SECRET` | for payments | Webhook signing secret (`whsec_…`) |
| `STRIPE_CURRENCY` | no | Currency, default `usd` |
| `STRIPE_AMOUNT` | no | Premium price in the smallest unit, default `4900` (= $49.00) |
| `IMGBB_API_KEY` | for uploads | ImgBB API key |

Generate `JWT_SECRET` with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## How authentication works

```
Browser ── Better Auth session cookie ──▶ Next.js  ── signs ──▶ JWT
   │                                                                  │
   └── Authorization: Bearer <jwt> ─────────────────────────▶ Express API
                                                            │ jwt.verify()
                                                            │ load user (Mongo)
                                                            │ role guard
                                                            ▼
                                                        route handler
```

1. The client calls `GET /api/session-token` on the Next.js server.
2. Next.js validates the Better Auth session, then signs `{ sub, role }` with
   `JWT_SECRET` (7 days).
3. Express verifies the signature/expiry, re-reads the user from MongoDB and
   runs `requireRole(...)` — so a blocked user or a stale role is rejected with
   **401** (not signed in / bad token) or **403** (wrong role / blocked).

---

## API reference

Base URL: `http://localhost:5000`
All protected routes need the header `Authorization: Bearer <token>`.

### Public

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/health` | Liveness check |
| GET | `/api/menu` | See search parameters below |
| GET | `/api/menu/categories` | `{ counts: { classic: 3, … } }` |
| GET | `/api/menu/:id` | Item + reviews; 404 for non-approved items |
| POST | `/api/menu/:id/reviews` | Customer only — `{ rating: 1-5, comment }` |

**`GET /api/menu` query parameters** (the challenge requirements):

| Param | Example | Meaning |
| --- | --- | --- |
| `search` | `?search=margherita` | Case-insensitive match on name/description |
| `category` | `?category=classic` | One of the six category slugs |
| `location` | `?location=dhaka` | Matches the restaurant area/city |
| `sort` | `?sort=price-asc` | `default`, `newest`, `price-asc`, `price-desc`, `rating` |
| `featured` | `?featured=true` | Only featured items |
| `page`, `pageSize` | `?page=2&pageSize=12` | Pagination (`pageSize` max 60) |

Response: `{ items, total, page, pageSize, pageCount, count }`

### Signed in (any role)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/profile` | Own profile |
| PATCH | `/api/profile` | `{ name?, image?, imageBase64?, businessName?, phone?, address? }` |
| POST | `/api/upload/image` | `{ image: "<base64>", fileName? }` → `{ url }` |
| GET | `/api/orders` | Own orders, `?status=&page=&pageSize=` |
| GET | `/api/orders/stats` | `{ total, pending, accepted, rejected, cancelled }` |
| GET | `/api/orders/recent` | `?limit=` short list |
| GET | `/api/orders/:id` | Owner, item's vendor, or admin |
| POST | `/api/orders` | **Customer only** — see rules below |
| PATCH | `/api/orders/:id/cancel` | **Customer only**, pending orders only |

`POST /api/orders` body: `{ itemId, deliveryDate: "YYYY-MM-DD", deliveryAddress, message? }`
→ 400 validation · 403 not approved / own item / blocked vendor · 409 duplicate.

### Vendor (`role: "vendor"`)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/vendor` | Overview: menu + order counters + plan |
| GET | `/api/vendor/menu` | Own items, `?status=` |
| GET | `/api/vendor/menu/stats` | `{ total, active, pending, rejected }` |
| POST | `/api/vendor/menu` | Creates a **pending** item · 403 `PLAN_LIMIT` |
| PATCH | `/api/vendor/menu/:id` | Update own item / toggle availability |
| DELETE | `/api/vendor/menu/:id` | Delete own item |
| GET | `/api/vendor/orders` | Incoming orders, `?status=&page=&pageSize=` |
| GET | `/api/vendor/orders/recent` | `?limit=` |
| GET | `/api/vendor/orders/stats` | Per-status counters |
| PATCH | `/api/vendor/orders/:id` | `{ action: "accept" \| "reject" }` — pending only, once |
| GET | `/api/subscription` | Plan usage — own plan by default, `?vendorId=` for an admin looking up a vendor (403 for anyone else) |
| POST | `/api/subscription/checkout` | Creates the Stripe Checkout Session → `{ url }` |
| GET | `/api/subscription/checkout/:sessionId` | Payment status for the success page |
| GET | `/api/subscription/transactions` | Own payment history |

### Admin (`role: "admin"`)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/admin/stats` | `{ userStats, menuStats, transactionStats }` |
| GET | `/api/admin/users` | `?q=&role=&page=&pageSize=` |
| GET | `/api/admin/users/:id` | One user (`{ user }`), 404 when the id is unknown |
| PATCH | `/api/admin/users/:id` | `{ isBlocked: true\|false }` (never self, never an admin) |
| GET | `/api/admin/menu` | `?q=&category=&vendorId=&status=&page=&pageSize=` |
| GET | `/api/admin/menu/vendors` | Filter options |
| GET | `/api/admin/menu/pending-count` | Pending review queue count |
| PATCH | `/api/admin/menu/:id` | `{ status?: "approved"\|"rejected", isActive?: boolean }` |
| DELETE | `/api/admin/menu/:id` | Remove an item |
| GET | `/api/admin/transactions` | Read-only payment log (`?status=&vendorId=`) |

> There is deliberately **no** endpoint that can modify a transaction.

### Webhook

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/webhooks/stripe` | Raw body + Stripe signature check |

Handles `checkout.session.completed` (records the transaction and activates
Premium for 30 days) and `checkout.session.expired` (records an `expired`
transaction). Re-delivered events are ignored because `stripeSessionId` is
unique — the flow is idempotent.

```bash
# forward Stripe events to the local server
stripe listen --forward-to localhost:5000/api/webhooks/stripe
```

---

## Challenge implementation notes

**Advanced search & sorting** — `GET /api/menu` builds a Mongo filter from
`search` (escaped, case-insensitive regex over `name`/`description`),
`category`, `location` and `featured`, then applies `sort`:
`price-asc` → `{ price: 1 }`, `price-desc` → `{ price: -1 }`, `rating` →
`{ rating: -1 }`, `default` → featured → rating → newest. Results are paginated
with `skip`/`limit` and returned with `total`/`pageCount`.

**JWT middleware flow** — `src/middleware/auth.js`:
`readToken()` → `jwt.verify(token, JWT_SECRET)` (401 on missing/expired/forged)
→ `collection("user").findOne(userIdFilter(sub))` (401 if gone) → blocked check
(403) → lazy downgrade of expired Premium plans → `req.user` →
`requireRole(...)` (403 on mismatch) → handler. Ownership is then re-checked
inside each handler (`vendorId`/`customerId` vs `req.user.id`), so no client
supplied id or role is ever trusted.

---

## Project layout

```
pizzahub-server/
├── index.js                  # Express app, CORS, route mounting, start-up
├── .env.example              # copy to .env
├── scripts/smoke.mjs         # end-to-end API checks (npm run smoke)
└── src/
    ├── db.js                 # Mongo connection, collections, indexes
    ├── middleware/
    │   ├── auth.js           # JWT verification + role guards
    │   └── error.js          # 404 + error handler
    ├── helpers/
    │   ├── ids.js            # ObjectId helpers, escaping
    │   ├── menu.js           # categories, statuses, item mapper
    │   ├── orders.js         # order mapper, status timeline, counters
    │   ├── plan.js           # Free/Premium plan limits
    │   ├── transactions.js   # payment record mapper
    │   ├── imgbb.js          # server-side image uploads
    │   └── validate.js       # body/query helpers
    └── routes/
        ├── menu.routes.js     # public menu + reviews
        ├── vendor.routes.js   # vendor menu + incoming orders
        ├── order.routes.js    # customer orders
        ├── admin.routes.js    # admin tools
        ├── profile.routes.js  # own profile
        ├── upload.routes.js  # ImgBB proxy
        └── payment.routes.js  # Stripe checkout + webhook
```

---

## Related repositories

> **TODO:** push both repositories to GitHub and paste the real URLs here and in
> the client README.
>
> - Client: `https://github.com/<your-username>/pizzahub-client`
> - Server: `https://github.com/<your-username>/pizzahub-server`
>
> The live server URL (`https://<your-server>/`) belongs in the client README
> as well.
