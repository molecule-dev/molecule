/**
 * SQL {@link EmailVerificationStore} on the bonded `@molecule/api-database` pool.
 *
 * Every value is a `$N` parameter and every identifier is a validated table
 * name or a fixed snake_case column. Timestamps are epoch-millisecond
 * `BIGINT`s, so comparisons behave the same on PostgreSQL, MySQL and SQLite.
 * No statement uses `RETURNING`: single-use consumption is a conditional
 * `UPDATE` whose affected-row count says whether this call won.
 *
 * @module
 */

import {
  type EmailVerificationPurpose,
  isEmailVerificationPurpose,
} from '@molecule/api-email-verification'

import type { DatabaseModule } from './optional-database.js'
import type {
  DatabaseEmailVerificationStoreOptions,
  EmailVerificationStore,
  StoredEmailVerification,
} from './types.js'

/** The table the shipped `src/__setup__/email-verifications.sql` creates. */
export const DEFAULT_EMAIL_VERIFICATION_TABLE = 'email_verifications'

/** A table name that is safe to write into SQL text. */
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** Every column, in insert order. */
const COLUMNS =
  'id, user_id, email, purpose, token_hash, created_at, expires_at, used_at, superseded_at'

/** A record row as the driver returns it (`BIGINT` may arrive as a string or bigint). */
interface EmailVerificationRow {
  id: string
  user_id: string
  email: string
  purpose: string
  token_hash: string
  created_at: number | string | bigint
  expires_at: number | string | bigint
  used_at: number | string | bigint | null
  superseded_at: number | string | bigint | null
}

/**
 * Validates a table name before it is written into SQL text.
 *
 * @param table - The table name.
 * @returns The same name.
 * @throws {Error} If the name is not a plain SQL identifier.
 */
function validateTable(table: string): string {
  if (!SQL_IDENTIFIER.test(table)) {
    throw new Error(
      `Invalid email verification table "${table}": use letters, digits and underscores, starting with a letter or underscore (at most 63 characters).`,
    )
  }
  return table
}

/**
 * Builds the PostgreSQL-dialect DDL for the records table; every molecule
 * database bond translates it. The default table's DDL ships as
 * `src/__setup__/email-verifications.sql`.
 *
 * @param table - Table name (defaults to `'email_verifications'`).
 * @returns Idempotent `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` statements.
 * @throws {Error} If `table` is not a plain SQL identifier.
 */
export function getEmailVerificationMigrationSql(
  table: string = DEFAULT_EMAIL_VERIFICATION_TABLE,
): string {
  const name = validateTable(table)
  return `CREATE TABLE IF NOT EXISTS ${name} (
  id VARCHAR(36) PRIMARY KEY NOT NULL,
  user_id VARCHAR(255) NOT NULL,
  email VARCHAR(320) NOT NULL,
  purpose VARCHAR(32) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  superseded_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_${name}_user_id_purpose ON ${name} (user_id, purpose);
CREATE INDEX IF NOT EXISTS idx_${name}_expires_at ON ${name} (expires_at);
`
}

/**
 * Converts a driver `BIGINT` value to a number.
 *
 * @param value - The column value.
 * @returns The value as a number.
 */
const toMillis = (value: number | string | bigint): number => Number(value)

/**
 * Converts a nullable driver `BIGINT` value to a number or `null`.
 *
 * @param value - The column value.
 * @returns The value as a number, or `null`.
 */
const toNullableMillis = (value: number | string | bigint | null): number | null =>
  value === null ? null : Number(value)

/**
 * Maps a row to a record. A row with an unknown purpose cannot verify anything,
 * so it maps to `null` (treated as no record).
 *
 * @param row - The row.
 * @returns The record, or `null` if the row is unusable.
 */
function toRecord(row: EmailVerificationRow): StoredEmailVerification | null {
  if (!isEmailVerificationPurpose(row.purpose)) return null
  return {
    id: row.id,
    userId: row.user_id,
    email: row.email,
    purpose: row.purpose,
    tokenHash: row.token_hash,
    createdAt: toMillis(row.created_at),
    expiresAt: toMillis(row.expires_at),
    usedAt: toNullableMillis(row.used_at),
    supersededAt: toNullableMillis(row.superseded_at),
  }
}

/**
 * Creates a SQL store on the bonded `@molecule/api-database` pool, which is
 * resolved on every call (bond the database before the first token is issued).
 * Run `src/__setup__/email-verifications.sql` — or
 * {@link getEmailVerificationMigrationSql} for a custom `table` — first.
 *
 * `insertAndSupersede` runs in one `withTransaction()` (joining the caller's,
 * if any) when the pool supports interactive transactions; on one that does
 * not (Cloudflare D1) its two statements run in sequence, and the provider's
 * newest-token check still rejects an older link.
 *
 * @param options - Optional table name.
 * @returns A database-backed store.
 * @throws {Error} If `options.table` is not a plain SQL identifier.
 */
export function createDatabaseEmailVerificationStore(
  options: DatabaseEmailVerificationStoreOptions = {},
): EmailVerificationStore {
  const table = validateTable(options.table ?? DEFAULT_EMAIL_VERIFICATION_TABLE)
  let database: Promise<DatabaseModule> | undefined

  const db = (): Promise<DatabaseModule> => {
    database ??= import('@molecule/api-database')
    return database
  }

  return {
    async insertAndSupersede(record: StoredEmailVerification): Promise<void> {
      const { getPool, query, withTransaction } = await db()
      const work = async (): Promise<void> => {
        await query(
          `UPDATE ${table} SET superseded_at = $1
           WHERE user_id = $2 AND purpose = $3 AND used_at IS NULL AND superseded_at IS NULL`,
          [record.createdAt, record.userId, record.purpose],
        )
        await query(
          `INSERT INTO ${table} (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            record.id,
            record.userId,
            record.email,
            record.purpose,
            record.tokenHash,
            record.createdAt,
            record.expiresAt,
            record.usedAt,
            record.supersededAt,
          ],
        )
      }
      if (typeof getPool().transaction === 'function') {
        await withTransaction(work)
      } else {
        await work()
      }
    },

    async findByTokenHash(tokenHash: string): Promise<StoredEmailVerification | null> {
      const { query } = await db()
      const result = await query<EmailVerificationRow>(
        `SELECT ${COLUMNS} FROM ${table} WHERE token_hash = $1`,
        [tokenHash],
      )
      const row = result.rows[0]
      return row ? toRecord(row) : null
    },

    async hasNewerPending(record: StoredEmailVerification): Promise<boolean> {
      const { query } = await db()
      const result = await query<{ id: string }>(
        `SELECT id FROM ${table}
         WHERE user_id = $1 AND purpose = $2 AND id <> $3
           AND used_at IS NULL AND superseded_at IS NULL
           AND (created_at > $4 OR (created_at = $4 AND id > $3))
         LIMIT 1`,
        [record.userId, record.purpose, record.id, record.createdAt],
      )
      return result.rows.length > 0
    },

    async consume(id: string, now: number): Promise<boolean> {
      const { query } = await db()
      const result = await query(
        `UPDATE ${table} SET used_at = $1
         WHERE id = $2 AND used_at IS NULL AND superseded_at IS NULL AND expires_at > $1`,
        [now, id],
      )
      return result.rowCount === 1
    },

    async markSuperseded(id: string, now: number): Promise<void> {
      const { query } = await db()
      await query(
        `UPDATE ${table} SET superseded_at = $1
         WHERE id = $2 AND used_at IS NULL AND superseded_at IS NULL`,
        [now, id],
      )
    },

    async deleteForUser(
      userId: string,
      purpose: EmailVerificationPurpose | undefined,
      now: number,
    ): Promise<number> {
      const { query } = await db()
      const scope = purpose === undefined ? 'user_id = $1' : 'user_id = $1 AND purpose = $2'
      const scopeValues: unknown[] = purpose === undefined ? [userId] : [userId, purpose]
      const nowParam = `$${scopeValues.length + 1}`
      // The still-redeemable rows first, so their count is exact; then the rest
      // (used, superseded, expired), so no address of the user is left behind.
      const redeemable = await query(
        `DELETE FROM ${table}
         WHERE ${scope} AND used_at IS NULL AND superseded_at IS NULL AND expires_at > ${nowParam}`,
        [...scopeValues, now],
      )
      await query(`DELETE FROM ${table} WHERE ${scope}`, scopeValues)
      return redeemable.rowCount ?? 0
    },

    async deleteExpired(now: number): Promise<number> {
      const { query } = await db()
      const result = await query(`DELETE FROM ${table} WHERE expires_at <= $1`, [now])
      return result.rowCount ?? 0
    },
  }
}
