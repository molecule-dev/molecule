/**
 * Deterministic naming for everything `@molecule/app-local-database-sqlite-wasm`
 * shares across pages and workers: OPFS directories, IndexedDB databases, Web
 * Locks, and BroadcastChannels.
 *
 * Kept self-contained so this package has zero dependency on
 * `@molecule/app-local-blob-store-web` while sharing the same `<namespace>/<key>/`
 * OPFS account directory layout.
 *
 * @module
 */

import { LocalDbError } from '@molecule/app-local-database'

const SAFE = /^[a-z0-9_-]{1,64}$/

const hex = (text: string): string =>
  Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * Validates and normalizes the provider namespace prefix.
 *
 * @param namespace - Application namespace prefix.
 * @returns Trimmed, validated namespace string.
 * @throws {LocalDbError} With code `'invalid'` when blank or unsafe.
 */
export function validateNamespace(namespace: string): string {
  const trimmed = typeof namespace === 'string' ? namespace.trim() : ''
  if (!trimmed || !SAFE.test(trimmed)) {
    throw new LocalDbError(
      'invalid',
      'SQLite WASM database provider requires a non-empty namespace matching /^[a-z0-9_-]{1,64}$/.',
    )
  }
  return trimmed
}

/**
 * Encodes a logical database name as a case-safe filesystem key (OPFS is
 * case-insensitive on macOS and iOS). Safe lower-case ASCII names pass
 * unchanged; anything else is UTF-8 hex-encoded with an `x-` prefix.
 *
 * @param name - Logical database name.
 * @returns Filesystem-safe key.
 * @throws {LocalDbError} With code `'invalid'` when blank or longer than 100 UTF-8 bytes.
 */
export function storageKey(name: string): string {
  if (!name) throw new LocalDbError('invalid', 'A local database needs a non-empty name.')
  if (SAFE.test(name) && !name.startsWith('x-')) return name
  const encoded = hex(name)
  if (encoded.length > 200) {
    throw new LocalDbError('invalid', 'The local database name is too long.')
  }
  return `x-${encoded}`
}

/** Derived OPFS, IndexedDB, Web Lock, and BroadcastChannel names for one database. */
export interface DatabaseNames {
  /** Filesystem-safe encoded name key. */
  key: string
  /** OPFS root namespace folder (`<namespace>`). */
  opfsRoot: string
  /** Absolute OPFS directory holding the SQLite SAH pool (`/<namespace>/<key>/sqlite`). */
  opfsSqliteDir: string
  /** SQLite VFS registration name for the OPFS SAH pool. */
  opfsVfs: string
  /** IndexedDB database and VFS name for the wa-sqlite fallback (`<namespace>:<key>:sqlite`). */
  idbSqlite: string
  /** Web Lock held by the page owning the single SQLite connection. */
  ownerLock: string
  /** Web Lock held by a page while its handle stays open (liveness signal). */
  clientLock: (clientId: string) => string
  /** BroadcastChannel used for owner discovery, join requests, and destroy broadcast. */
  control: string
  /** BroadcastChannel dedicated to one follower page and the owner's worker. */
  channel: (clientId: string) => string
}

/**
 * Computes every shared storage, lock, and channel name for `(namespace, name)`.
 *
 * @param namespace - Application namespace prefix.
 * @param name - Logical database name.
 * @returns Derived {@link DatabaseNames}.
 */
export function databaseNamesFor(namespace: string, name: string): DatabaseNames {
  const ns = validateNamespace(namespace)
  const key = storageKey(name)
  const base = `${ns}:${key}`
  return {
    key,
    opfsRoot: ns,
    opfsSqliteDir: `/${ns}/${key}/sqlite`,
    opfsVfs: `sahpool-${ns}-${key}`,
    idbSqlite: `${base}:sqlite`,
    ownerLock: `${base}:owner`,
    clientLock: (clientId) => `${base}:client:${clientId}`,
    control: `${base}:control`,
    channel: (clientId) => `${base}:client:${clientId}`,
  }
}
