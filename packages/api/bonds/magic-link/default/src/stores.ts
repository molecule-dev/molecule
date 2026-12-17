/**
 * In-memory and `@molecule/api-database` stores for magic links. Both keep
 * only the SHA-256 hash of each token.
 *
 * @module
 */

import { hasPool, query, type QueryResult } from '@molecule/api-database'

import type {
  DatabaseMagicLinkStoreOptions,
  MagicLinkRecord,
  MagicLinkStore,
  MemoryMagicLinkStoreOptions,
} from './types.js'

/** Default links table. */
const DEFAULT_TABLE = 'magic_links'

/** Default most links the memory store keeps. */
const DEFAULT_MAX_ENTRIES = 10_000

/** Largest accepted `maxEntries`. */
const MAX_MAX_ENTRIES = 1_000_000

/** A table name that is safe to write into SQL text. */
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** Driver messages for a missing table (Postgres/PGlite, SQLite, MySQL). */
const MISSING_TABLE = /does not exist|no such table|doesn't exist/i

/** Columns read back from the links table, in a fixed order. */
const COLUMNS =
  'id, token_hash, email, user_id, redirect_to, metadata, expires_at, used_at, created_at'

/** Advice appended to every "no database" error. */
const MEMORY_STORE_HINT =
  "or, for a single-process app or tests, pass createProvider({ store: createMemoryStore() }) from '@molecule/api-magic-link-default'"

/** A links-table row as the database bonds return it. */
interface MagicLinkRow {
  id: string
  token_hash: string
  email: string
  user_id: string | null
  redirect_to: string | null
  metadata: string | Record<string, unknown> | null
  expires_at: string | Date
  used_at: string | Date | null
  created_at: string | Date
}

/**
 * Copies a record so callers can never mutate what a store holds.
 *
 * @param record - The record.
 * @returns A deep copy.
 */
const copyRecord = (record: MagicLinkRecord): MagicLinkRecord => ({
  ...record,
  metadata: record.metadata === null ? null : structuredClone(record.metadata),
  expiresAt: new Date(record.expiresAt.getTime()),
  usedAt: record.usedAt === null ? null : new Date(record.usedAt.getTime()),
  createdAt: new Date(record.createdAt.getTime()),
})

/**
 * Creates an in-memory store. Links live in this process only and are lost
 * on restart: use it for a single-process app or tests, never behind a load
 * balancer or on more than one machine (a link issued on one instance would
 * read as `invalid` on another).
 *
 * @param options - Optional `maxEntries` limit.
 * @returns The store.
 * @throws {Error} When `maxEntries` is not a whole number from 1 to 1,000,000.
 */
export const createMemoryStore = (options: MemoryMagicLinkStoreOptions = {}): MagicLinkStore => {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_MAX_ENTRIES) {
    throw new Error('createMemoryStore(): maxEntries must be a whole number from 1 to 1000000.')
  }
  const byId = new Map<string, MagicLinkRecord>()
  const idByHash = new Map<string, string>()

  /**
   * Removes a record from both indexes.
   *
   * @param record - The record.
   */
  const remove = (record: MagicLinkRecord): void => {
    byId.delete(record.id)
    idByHash.delete(record.tokenHash)
  }

  /**
   * Removes records matching a test, oldest first, while `keepGoing()` holds.
   *
   * @param matches - Which records to remove.
   * @param keepGoing - Checked before each removal.
   * @returns How many records were removed.
   */
  const removeWhere = (
    matches: (record: MagicLinkRecord) => boolean,
    keepGoing: () => boolean = () => true,
  ): number => {
    let removed = 0
    for (const record of byId.values()) {
      if (!keepGoing()) break
      if (matches(record)) {
        remove(record)
        removed++
      }
    }
    return removed
  }

  /**
   * Makes room for one more record: expired first, then used, then oldest.
   */
  const makeRoom = (): void => {
    const now = Date.now()
    const full = (): boolean => byId.size >= maxEntries
    removeWhere((record) => record.expiresAt.getTime() <= now, full)
    removeWhere((record) => record.usedAt !== null, full)
    removeWhere(() => true, full)
  }

  return {
    async insert(record: MagicLinkRecord): Promise<void> {
      if (byId.has(record.id) || idByHash.has(record.tokenHash)) {
        throw new Error('Magic link already stored (duplicate id or token hash).')
      }
      if (byId.size >= maxEntries) makeRoom()
      byId.set(record.id, copyRecord(record))
      idByHash.set(record.tokenHash, record.id)
    },

    async findByTokenHash(tokenHash: string): Promise<MagicLinkRecord | null> {
      const id = idByHash.get(tokenHash)
      const record = id === undefined ? undefined : byId.get(id)
      return record === undefined ? null : copyRecord(record)
    },

    async consume(id: string, now: Date): Promise<boolean> {
      // No await between the check and the write: atomic on the event loop.
      const record = byId.get(id)
      if (record === undefined || record.usedAt !== null) return false
      if (record.expiresAt.getTime() <= now.getTime()) return false
      record.usedAt = new Date(now.getTime())
      return true
    },

    async deleteUnusedForEmail(email: string): Promise<number> {
      return removeWhere((record) => record.email === email && record.usedAt === null)
    },

    async deleteExpired(now: Date): Promise<number> {
      const cutoff = now.getTime()
      return removeWhere((record) => record.expiresAt.getTime() <= cutoff)
    },
  }
}

/**
 * Converts a database timestamp to a `Date`.
 *
 * @param value - A `Date` (postgres/mysql) or ISO text (sqlite).
 * @returns The date.
 */
const toDate = (value: string | Date): Date => {
  return value instanceof Date ? new Date(value.getTime()) : new Date(value)
}

/**
 * Checks for a plain JSON object (not an array, `null`, `Date`, class instance, …).
 *
 * @param value - The candidate.
 * @returns `true` for a plain object.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Reads stored metadata: a JSON/JSONB column comes back parsed, a TEXT column as JSON text.
 *
 * @param value - The stored value.
 * @returns The metadata object, or `null` when absent or not a JSON object.
 */
const parseMetadata = (value: MagicLinkRow['metadata']): Record<string, unknown> | null => {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return isPlainObject(value) ? value : null
  try {
    const parsed: unknown = JSON.parse(value)
    return isPlainObject(parsed) ? parsed : null
  } catch (_error) {
    // Unparseable metadata is dropped from the read; the link itself still verifies.
    return null
  }
}

/**
 * Converts a links-table row to a record.
 *
 * @param row - The row.
 * @returns The record.
 */
const rowToRecord = (row: MagicLinkRow): MagicLinkRecord => ({
  id: String(row.id),
  tokenHash: row.token_hash,
  email: row.email,
  userId: row.user_id ?? null,
  redirectTo: row.redirect_to ?? null,
  metadata: parseMetadata(row.metadata),
  expiresAt: toDate(row.expires_at),
  usedAt: row.used_at === null || row.used_at === undefined ? null : toDate(row.used_at),
  createdAt: toDate(row.created_at),
})

/**
 * Creates a store that keeps links in a SQL table through
 * `@molecule/api-database`. Run `src/__setup__/magic-links.sql` (shipped
 * with this package) as a migration first.
 *
 * @param options - Optional pool and table name.
 * @returns The store.
 * @throws {Error} When `tableName` is not a plain SQL identifier.
 */
export const createDatabaseStore = (
  options: DatabaseMagicLinkStoreOptions = {},
): MagicLinkStore => {
  const table = options.tableName ?? DEFAULT_TABLE
  if (!SQL_IDENTIFIER.test(table)) {
    throw new Error(
      'createDatabaseStore(): tableName must be letters, digits and "_", starting with a letter or "_".',
    )
  }
  const pool = options.pool

  const insertSql =
    `INSERT INTO ${table} (id, token_hash, email, user_id, redirect_to, metadata, expires_at, created_at) ` +
    'VALUES ($1, $2, $3, $4, $5, $6, $7, $8)'
  const findSql = `SELECT ${COLUMNS} FROM ${table} WHERE token_hash = $1`
  // One conditional UPDATE: of concurrent consumes of one link only one changes a row.
  const consumeSql = `UPDATE ${table} SET used_at = $2 WHERE id = $1 AND used_at IS NULL AND expires_at > $2`
  const revokeSql = `DELETE FROM ${table} WHERE email = $1 AND used_at IS NULL`
  const pruneSql = `DELETE FROM ${table} WHERE expires_at <= $1`

  /**
   * Runs one parameterized statement on the configured or bonded pool.
   *
   * @param text - The SQL.
   * @param values - The `$N` parameters.
   * @returns The result.
   * @throws {Error} Naming the fix when no database is bonded or the table is missing.
   */
  const run = async <T = Record<string, unknown>>(
    text: string,
    values: unknown[],
  ): Promise<QueryResult<T>> => {
    if (pool === undefined && !hasPool()) {
      throw new Error(
        `No database is bonded, so magic links cannot be stored. Bond @molecule/api-database (setPool) before issuing links, ${MEMORY_STORE_HINT}.`,
      )
    }
    try {
      return pool === undefined ? await query<T>(text, values) : await pool.query<T>(text, values)
    } catch (error) {
      if (
        error instanceof Error &&
        MISSING_TABLE.test(error.message) &&
        error.message.includes(table)
      ) {
        throw new Error(
          `The "${table}" table is missing. Copy src/__setup__/magic-links.sql from @molecule/api-magic-link-default into api/migrations/ unchanged and run your migrations.`,
          { cause: error },
        )
      }
      throw error
    }
  }

  return {
    async insert(record: MagicLinkRecord): Promise<void> {
      await run(insertSql, [
        record.id,
        record.tokenHash,
        record.email,
        record.userId,
        record.redirectTo,
        record.metadata === null ? null : JSON.stringify(record.metadata),
        record.expiresAt,
        record.createdAt,
      ])
    },

    async findByTokenHash(tokenHash: string): Promise<MagicLinkRecord | null> {
      const result = await run<MagicLinkRow>(findSql, [tokenHash])
      const row = result.rows[0]
      // An exact match even on a database whose text comparison ignores case.
      return row !== undefined && row.token_hash === tokenHash ? rowToRecord(row) : null
    },

    async consume(id: string, now: Date): Promise<boolean> {
      const result = await run(consumeSql, [id, now])
      return result.rowCount === 1
    },

    async deleteUnusedForEmail(email: string): Promise<number> {
      const result = await run(revokeSql, [email])
      return result.rowCount ?? 0
    },

    async deleteExpired(now: Date): Promise<number> {
      const result = await run(pruneSql, [now])
      return result.rowCount ?? 0
    },
  }
}
