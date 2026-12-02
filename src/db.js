import { MongoClient } from "mongodb"

/**
 * Single Mongo connection shared by every route.
 *
 * `connectToDatabase()` runs once at start-up (from index.js), then all
 * routes call `collection("menuItems")` etc. to get a handle.
 */

const MONGODB_URI = process.env.MONGODB_URI
const DATABASE_NAME = process.env.MONGODB_DB || "pizzahubdb"

// The four business collections. Better Auth owns its own `user`,
// `session` and `account` collections — we never create those.
export const USERS = "user"
export const MENU_ITEMS = "menuItems"
export const ORDERS = "orders"
export const TRANSACTIONS = "transactions"

let client = null
let database = null

export async function connectToDatabase() {
  if (!MONGODB_URI) {
    throw new Error("MONGODB_URI is missing from the server .env file.")
  }

  client = new MongoClient(MONGODB_URI)
  await client.connect()
  database = client.db(DATABASE_NAME)

  await ensureIndexes(database)

  console.log(`Connected to MongoDB database "${DATABASE_NAME}"`)
  return database
}

export function getDb() {
  if (!database) {
    throw new Error("Database is not connected yet — call connectToDatabase().")
  }
  return database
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
      // An index from the seed scripts may already exist under another
      // name — that is fine, indexes are an optimisation, not a requirement.
      console.warn(`Index skipped on ${name}: ${error.message}`)
    }
  }
}

export async function closeDatabase() {
  if (client) await client.close()
}
