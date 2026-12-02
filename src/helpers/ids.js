import { ObjectId } from "mongodb"

/**
 * Small id helpers shared by every route.
 *
 * Better Auth stores user `_id` as an ObjectId, while our own collections
 * always use ObjectIds — but some seeded rows use plain strings, so lookups
 * accept both.
 */

export function toObjectId(id) {
  return ObjectId.isValid(id) ? new ObjectId(id) : null
}

export function userIdFilter(id) {
  const filter = { _id: id }
  if (ObjectId.isValid(id)) {
    return { $or: [{ _id: new ObjectId(id) }, { _id: id }] }
  }
  return filter
}

export function documentId(doc) {
  return doc?._id ? doc._id.toString() : null
}

export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
