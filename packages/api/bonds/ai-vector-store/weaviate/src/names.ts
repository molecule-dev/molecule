/**
 * Maps molecule collection names to Weaviate class names, and molecule record
 * ids to Weaviate object ids.
 *
 * Weaviate class names must match `[A-Z][_0-9A-Za-z]*` and object ids must be
 * UUIDs, while a molecule collection name or record id is any string. Class
 * names are therefore the class prefix plus a reversible encoding of the
 * collection name (`docs` → `Mol_docs`, `my-docs` → `Mol_my_2ddocs`), and
 * object ids are a deterministic UUIDv5 of the record id. The original record
 * id travels in the object's `_mol_id` property, so `query` and `fetch` return
 * it unchanged.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import {
  assertClassPrefix,
  assertWellFormed,
  decodeIdentifier,
  encodeIdentifier,
} from './identifier.js'

/** The default prefix of every Weaviate class the provider creates. */
export const DEFAULT_CLASS_PREFIX = 'Mol_'

/**
 * The RFC 9562 namespace every record id is hashed under (UUIDv5). Fixed
 * forever: changing it would re-address every object already stored. Any
 * UUIDv5 implementation reproduces an object id from it, e.g. Python's
 * `uuid.uuid5(uuid.UUID(WEAVIATE_OBJECT_ID_NAMESPACE), record_id)`.
 */
export const WEAVIATE_OBJECT_ID_NAMESPACE = 'e1854909-08a0-4970-aba2-331c3967b208'

/** The namespace as raw bytes, for hashing. */
const NAMESPACE_BYTES = Buffer.from(WEAVIATE_OBJECT_ID_NAMESPACE.replaceAll('-', ''), 'hex')

/**
 * Returns the Weaviate class that stores a molecule collection. Deterministic
 * and injective: the same collection name always maps to the same class, and
 * two different names never share one. Use it to find a collection in the
 * Weaviate console or in a raw REST/GraphQL call.
 *
 * @param collection - The molecule collection name (any well-formed string).
 * @param prefix - The class prefix the provider was configured with. Defaults to `'Mol_'`.
 * @returns The Weaviate class name, e.g. `Mol_docs`.
 * @throws {TypeError} when the prefix is invalid or the name contains a lone surrogate.
 */
export function toWeaviateClassName(
  collection: string,
  prefix: string = DEFAULT_CLASS_PREFIX,
): string {
  assertClassPrefix(prefix)
  return `${prefix}${encodeIdentifier(collection)}`
}

/**
 * Recovers the molecule collection name from a Weaviate class name — the
 * inverse of {@link toWeaviateClassName}.
 *
 * @param className - A Weaviate class name.
 * @param prefix - The class prefix the provider was configured with. Defaults to `'Mol_'`.
 * @returns The collection name, or `undefined` for a class this provider did not name
 * (no prefix, or not a canonical encoding).
 * @throws {TypeError} when the prefix is invalid.
 */
export function fromWeaviateClassName(
  className: string,
  prefix: string = DEFAULT_CLASS_PREFIX,
): string | undefined {
  assertClassPrefix(prefix)
  if (!className.startsWith(prefix)) return undefined
  return decodeIdentifier(className.slice(prefix.length))
}

/**
 * Returns the Weaviate object id (a UUIDv5 string) that stores a molecule
 * record id. Deterministic and stable across processes and releases, so the
 * same record id always upserts over, fetches, and deletes the same object.
 *
 * @param id - The molecule record id (any well-formed string).
 * @returns The lowercase, hyphenated UUIDv5 Weaviate stores the record under.
 * @throws {TypeError} when the id contains a lone surrogate (two such ids would share an object).
 */
export function toWeaviateObjectId(id: string): string {
  assertWellFormed(id, 'Record ids')
  const bytes = createHash('sha1').update(NAMESPACE_BYTES).update(id, 'utf8').digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
