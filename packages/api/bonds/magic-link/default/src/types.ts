/**
 * Store and configuration types for the default magic-link provider.
 *
 * @module
 */

import type { DatabasePool } from '@molecule/api-database'

/**
 * One stored link. Holds the SHA-256 hash of the token, never the token.
 */
export interface MagicLinkRecord {
  /** Link id (a random UUID). */
  id: string

  /** Lowercase hex SHA-256 of the token (64 characters). */
  tokenHash: string

  /** Normalized (trimmed, lowercased) email address. */
  email: string

  /** User id passed to `issue()`, or `null`. */
  userId: string | null

  /** Validated same-origin redirect path, or `null`. */
  redirectTo: string | null

  /** JSON metadata passed to `issue()`, or `null`. */
  metadata: Record<string, unknown> | null

  /** When the token stops verifying. */
  expiresAt: Date

  /** When the token was consumed, or `null` while unused. */
  usedAt: Date | null

  /** When the link was issued. */
  createdAt: Date
}

/**
 * Persistence for magic links. Implement it to keep links somewhere other
 * than `@molecule/api-database` or memory; `consume()` MUST be atomic.
 */
export interface MagicLinkStore {
  /**
   * Stores a new link.
   *
   * @param record - The link (token hash only).
   */
  insert(record: MagicLinkRecord): Promise<void>

  /**
   * Reads the link with exactly this token hash.
   *
   * @param tokenHash - Lowercase hex SHA-256 of the token.
   * @returns The link, or `null`.
   */
  findByTokenHash(tokenHash: string): Promise<MagicLinkRecord | null>

  /**
   * Marks a link used, atomically, only if it is still unused and expires
   * after `now`. Of concurrent calls for one link at most one may return `true`.
   *
   * @param id - The link id.
   * @param now - The consume time (stored as `usedAt`).
   * @returns `true` when this call consumed the link.
   */
  consume(id: string, now: Date): Promise<boolean>

  /**
   * Deletes every unused link of an address, expired or not.
   *
   * @param email - The normalized address.
   * @returns How many links were deleted.
   */
  deleteUnusedForEmail(email: string): Promise<number>

  /**
   * Deletes every link (used or not) that expires at or before `now`.
   *
   * @param now - The cut-off.
   * @returns How many links were deleted.
   */
  deleteExpired(now: Date): Promise<number>
}

/**
 * Options for `createMemoryStore()`.
 */
export interface MemoryMagicLinkStoreOptions {
  /**
   * Most links kept at once, 1 to 1,000,000. At the limit, expired links are
   * pruned first, then used links, then the oldest unused links.
   *
   * @defaultValue 10000
   */
  maxEntries?: number
}

/**
 * Options for `createDatabaseStore()`.
 */
export interface DatabaseMagicLinkStoreOptions {
  /**
   * Pool to query. Defaults to the pool bonded with `@molecule/api-database`,
   * looked up on every call.
   */
  pool?: DatabasePool

  /**
   * Table holding the links (letters, digits and `_`; it is written into SQL).
   *
   * @defaultValue 'magic_links'
   */
  tableName?: string
}

/**
 * Options for `createProvider()`. Every field is optional.
 */
export interface DefaultMagicLinkConfig {
  /**
   * Where links are kept. Defaults to `createDatabaseStore()` (the bonded
   * `@molecule/api-database`); pass `createMemoryStore()` for a
   * single-process app or tests.
   */
  store?: MagicLinkStore

  /**
   * Lifetime of a link issued without `ttlSeconds`, 1 to 3600 seconds.
   *
   * @defaultValue 900
   */
  defaultTtlSeconds?: number
}
