/**
 * Deterministic storage naming for OPFS directories and IndexedDB databases.
 *
 * Kept self-contained so `@molecule/app-local-blob-store-web` has zero
 * dependency on `@molecule/app-local-database-sqlite-wasm` while using the exact
 * same `<namespace>/<key>/` account layout so both can share an account folder.
 *
 * @module
 */

import { LocalBlobError } from '@molecule/app-local-blob-store'

const SAFE = /^[a-z0-9_-]{1,64}$/

const hex = (text: string): string =>
  Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * Validates and normalizes the provider namespace prefix.
 *
 * @param namespace - Application namespace prefix.
 * @returns Trimmed, validated namespace string.
 * @throws {LocalBlobError} With code `'invalid'` when blank or unsafe.
 */
export function validateNamespace(namespace: string): string {
  const trimmed = typeof namespace === 'string' ? namespace.trim() : ''
  if (!trimmed || !SAFE.test(trimmed)) {
    throw new LocalBlobError(
      'invalid',
      'Local blob store provider requires a non-empty namespace matching /^[a-z0-9_-]{1,64}$/.',
    )
  }
  return trimmed
}

/**
 * Encodes a store name as a case-safe filesystem key (OPFS is case-insensitive
 * on macOS/iOS). Safe lower-case ASCII names pass unchanged; anything else is
 * UTF-8 hex-encoded with an `x-` prefix.
 *
 * @param name - Logical store name.
 * @returns Filesystem-safe key.
 */
export function storageKey(name: string): string {
  if (!name) throw new LocalBlobError('invalid', 'A local blob store needs a non-empty name.')
  if (SAFE.test(name) && !name.startsWith('x-')) return name
  const encoded = hex(name)
  if (encoded.length > 200) {
    throw new LocalBlobError('invalid', 'The local blob store name is too long.')
  }
  return `x-${encoded}`
}

/**
 * Maps a blob key (1–100 UTF-8 bytes) to a 2-hex-char shard directory and a
 * case-safe filename so no single OPFS directory accumulates too many entries.
 *
 * @param key - Opaque blob key.
 * @returns `{ shard, file }` names.
 */
export function blobPath(key: string): { shard: string; file: string } {
  if (!key) throw new LocalBlobError('invalid', 'A blob needs a non-empty key.')
  const byteLength = new TextEncoder().encode(key).byteLength
  if (byteLength > 100) {
    throw new LocalBlobError('invalid', 'The blob key is too long (100 UTF-8 bytes at most).')
  }
  const file = SAFE.test(key) && !key.startsWith('x-') ? `k-${key}` : `x-${hex(key)}`
  // 32-bit FNV-1a solely to spread keys evenly across 256 shard directories.
  let hash = 0x811c9dc5
  for (let i = 0; i < file.length; i++) {
    hash ^= file.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return { shard: ((hash >>> 0) & 0xff).toString(16).padStart(2, '0'), file }
}

/** Derived OPFS and IndexedDB names for one logical blob store. */
export interface BlobStoreNames {
  key: string
  opfsRoot: string
  opfsBlobDir: string
  idbBlobs: string
}

/**
 * Computes OPFS and IndexedDB names for `(namespace, name)`.
 *
 * @param namespace - Application namespace prefix.
 * @param name - Logical store name.
 * @returns Derived {@link BlobStoreNames}.
 */
export function blobNamesFor(namespace: string, name: string): BlobStoreNames {
  const ns = validateNamespace(namespace)
  const key = storageKey(name)
  return {
    key,
    opfsRoot: ns,
    opfsBlobDir: `${ns}/${key}/blobs`,
    idbBlobs: `${ns}:${key}:blobs`,
  }
}
