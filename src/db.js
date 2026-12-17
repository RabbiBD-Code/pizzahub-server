import { MongoClient } from "mongodb"

/**
 * Single Mongo connection shared by every route.
 *
 * Locally, `index.js` calls `connectToDatabase()` once at start-up. On Vercel
 * the module is imported by the platform instead, so `index.js` awaits the
 * same function from a middleware on the first request.
 *
 * The connection state lives on `globalThis` so a warm function instance keeps
 * its client between requests instead of opening a new one every time.
 */

const MONGODB_URI = process.env.MONGODB_URI
const DATABASE_NAME = process.env.MONGODB_DB || "pizzahubdb"

// The four business collections. Better Auth owns its own `user`,
// `session` and `account` collections — we never create those.
export const USERS = "user"
export const MENU_ITEMS = "menuItems"
export const ORDERS = "orders"
export const TRANSACTIONS = "transactions"

const state = (globalThis.__pizzahubDb ??= {
  client: null,
  database: null,
  connecting: null,
})

export async function connectToDatabase() {
  if (state.database) return state.database

  // Concurrent first requests share one handshake instead of racing.
  if (!state.connecting) {
    state.connecting = (async () => {
      if (!MONGODB_URI) {
        throw new Error("MONGODB_URI is missing from the server .env file.")
      }

      const client = new MongoClient(MONGODB_URI)
      await client.connect()
      const database = client.db(DATABASE_NAME)

      await ensureIndexes(database)

      state.client = client
      state.database = database

      console.log(`Connected to MongoDB database "${DATABASE_NAME}"`)
      return database
    })().catch((error) => {
      // Allow the next request to retry a failed handshake.
      state.connecting = null
      throw error
    })
  }

  return state.connecting
}

export function getDb() {
  if (!state.database) {
    throw new Error(
      "Database is not connected yet — await connectToDatabase() first."
    )
  }
  return state.database
}

export function collection(name) {
  return getDb().collection(name)
}

/** Speeds up the common "my orders" / "my menu items" lookups. */
async function ensureIndexes(db) {
  const specs = [
    [MENU_ITEMS, { vendorId: 1, createdAt: -1 }],
    [MENU_ITEMS, { status: 1, isFeatured: -1 }],
    [ORDERS, { customerId: 1, createdAt: -1 }],
    [ORDERS, { vendorId: 1, createdAt: -1 }],
    [TRANSACTIONS, { stripeSessionId: 1 }],
    [TRANSACTIONS, { vendorId: 1, createdAt: -1 }],
  ]

  for (const [name, keys] of specs) {
    try {
      await db.collection(name).createIndex(keys)
    } catch (error) {
      // An index from a seed script may already exist under another
      // name — that is fine, indexes are an optimisation, not a requirement.
      console.warn(`Index skipped on ${name}: ${error.message}`)
    }
  }
}

export async function closeDatabase() {
  if (state.client) await state.client.close()
  state.client = null
  state.database = null
  state.connecting = null
}
