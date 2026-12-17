/**
 * Maps molecule record ids to Qdrant point ids.
 *
 * Qdrant only accepts an unsigned integer or a UUID as a point id, while a
 * molecule `VectorRecord.id` is any string (`'doc-1'`, a slug, a database key).
 * Each id is therefore mapped to a deterministic UUIDv5 (RFC 9562, SHA-1 over a
 * fixed namespace), and the original id travels in the point payload so
 * `query` and `fetch` return it unchanged.
 *
 * @module
 */

import { createHash } from 'node:crypto'

/**
 * The UUIDv5 namespace every molecule record id is hashed under. Changing it
 * would re-address every point already stored, so it is fixed forever.
 */
const POINT_ID_NAMESPACE = Buffer.from('c6f9230437d84548b27f6bdfb4f5bb78', 'hex')

/**
 * Returns the Qdrant point id (a UUIDv5 string) that stores a molecule record id.
 * The mapping is deterministic and stable across processes and releases, so the
 * same record id always upserts over, fetches, and deletes the same point. Use
 * it to find a record's point in the Qdrant dashboard or in a raw REST call.
 *
 * @param id - The molecule record id (any string).
 * @returns The lowercase, hyphenated UUIDv5 Qdrant stores the record under.
 */
export function toQdrantPointId(id: string): string {
  const bytes = createHash('sha1').update(POINT_ID_NAMESPACE).update(id, 'utf8').digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
