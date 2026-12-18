/**
 * In-memory and `@molecule/api-database` persistence stores for phone verification.
 *
 * @module
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import type * as DatabaseApi from '@molecule/api-database'
import type { DatabaseConnection, DatabasePool, DatabaseTransaction } from '@molecule/api-database'

import type {
  DatabasePhoneVerificationStoreOptions,
  IncrementAttemptsResult,
  PhoneVerificationStore,
  StoredPhoneVerificationChallenge,
  StoredPhoneVerificationRecord,
} from './types.js'

const SAFE_TABLE_PREFIX_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/** Validates that a SQL table prefix contains only safe identifier characters. */
function validateTablePrefix(prefix: string): string {
  if (!SAFE_TABLE_PREFIX_RE.test(prefix)) {
    throw new Error(
      `Invalid phone verification tablePrefix "${prefix}": must match /^[a-zA-Z_][a-zA-Z0-9_]*$/.`,
    )
  }
  return prefix
}

/**
 * Generates PostgreSQL-compatible DDL SQL for {@link createDatabasePhoneVerificationStore}.
 *
 * @param tablePrefix - Table prefix (defaults to `'phone_verification'`).
 * @returns Idempotent `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` DDL.
 */
export function getPhoneVerificationMigrationSql(tablePrefix = 'phone_verification'): string {
  const prefix = validateTablePrefix(tablePrefix)
  return `CREATE TABLE IF NOT EXISTS ${prefix}_challenges (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  phone TEXT NOT NULL,
  code_salt TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_${prefix}_challenges_subject ON ${prefix}_challenges (subject_id);

CREATE TABLE IF NOT EXISTS ${prefix}_events (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  phone TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_${prefix}_events_subject_sent ON ${prefix}_events (subject_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_${prefix}_events_phone_sent ON ${prefix}_events (phone, sent_at);
CREATE INDEX IF NOT EXISTS idx_${prefix}_events_sent ON ${prefix}_events (sent_at);

CREATE TABLE IF NOT EXISTS ${prefix}_records (
  subject_id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL
);`
}

/**
 * Default PostgreSQL migration SQL for the `phone_verification_*` tables.
 */
export const PHONE_VERIFICATION_MIGRATION_SQL = getPhoneVerificationMigrationSql()

/**
 * Creates an in-memory {@link PhoneVerificationStore} suitable for single-process
 * development and automated tests. For multi-instance production deployments, use
 * {@link createDatabasePhoneVerificationStore}.
 *
 * @returns In-memory phone verification store.
 */
export function createMemoryPhoneVerificationStore(): PhoneVerificationStore {
  const challengesBySubject = new Map<string, StoredPhoneVerificationChallenge>()
  const challengesById = new Map<string, StoredPhoneVerificationChallenge>()
  const sendEvents: Array<{ id: string; subjectId: string; phone: string; sentAt: Date }> = []
  const verifiedRecords = new Map<string, StoredPhoneVerificationRecord>()

  return {
    async saveChallenge(challenge: StoredPhoneVerificationChallenge): Promise<void> {
      const existing = challengesBySubject.get(challenge.subjectId)
      if (existing) {
        challengesById.delete(existing.id)
      }
      const copy: StoredPhoneVerificationChallenge = { ...challenge }
      challengesBySubject.set(copy.subjectId, copy)
      challengesById.set(copy.id, copy)
    },

    async getChallenge(subjectId: string): Promise<StoredPhoneVerificationChallenge | null> {
      const challenge = challengesBySubject.get(subjectId)
      return challenge ? { ...challenge } : null
    },

    async incrementAttempts(
      challengeId: string,
      maxAttempts: number,
    ): Promise<IncrementAttemptsResult> {
      const challenge = challengesById.get(challengeId)
      if (!challenge) {
        return { attempts: maxAttempts, exhausted: true }
      }
      if (challenge.attempts >= maxAttempts) {
        challengesById.delete(challenge.id)
        if (challengesBySubject.get(challenge.subjectId)?.id === challenge.id) {
          challengesBySubject.delete(challenge.subjectId)
        }
        return { attempts: maxAttempts, exhausted: true }
      }
      challenge.attempts += 1
      const exhausted = challenge.attempts >= maxAttempts
      if (exhausted) {
        challengesById.delete(challenge.id)
        if (challengesBySubject.get(challenge.subjectId)?.id === challenge.id) {
          challengesBySubject.delete(challenge.subjectId)
        }
      }
      return { attempts: challenge.attempts, exhausted }
    },

    async consumeChallenge(challengeId: string, now: Date): Promise<boolean> {
      const challenge = challengesById.get(challengeId)
      if (!challenge || challenge.expiresAt.getTime() <= now.getTime()) {
        if (challenge) {
          challengesById.delete(challenge.id)
          if (challengesBySubject.get(challenge.subjectId)?.id === challenge.id) {
            challengesBySubject.delete(challenge.subjectId)
          }
        }
        return false
      }
      challengesById.delete(challenge.id)
      if (challengesBySubject.get(challenge.subjectId)?.id === challenge.id) {
        challengesBySubject.delete(challenge.subjectId)
      }
      return true
    },

    async deleteChallengesForSubject(subjectId: string): Promise<void> {
      const existing = challengesBySubject.get(subjectId)
      if (existing) {
        challengesBySubject.delete(subjectId)
        challengesById.delete(existing.id)
      }
    },

    async recordSendEvent(event: {
      subjectId: string
      phone: string
      sentAt: Date
    }): Promise<string> {
      const id = randomUUID()
      sendEvents.push({ id, ...event })
      return id
    },

    async deleteSendEvent(eventId: string): Promise<void> {
      const index = sendEvents.findIndex((event) => event.id === eventId)
      if (index !== -1) {
        sendEvents.splice(index, 1)
      }
    },

    async countSendEvents(filter: {
      subjectId?: string
      phone?: string
      since: Date
    }): Promise<number> {
      const sinceMs = filter.since.getTime()
      let count = 0
      for (const event of sendEvents) {
        if (event.sentAt.getTime() < sinceMs) continue
        if (filter.subjectId !== undefined && event.subjectId !== filter.subjectId) continue
        if (filter.phone !== undefined && event.phone !== filter.phone) continue
        count += 1
      }
      return count
    },

    async getLastSendAt(subjectId: string): Promise<Date | null> {
      let latest: Date | null = null
      for (const event of sendEvents) {
        if (event.subjectId !== subjectId) continue
        if (!latest || event.sentAt.getTime() > latest.getTime()) {
          latest = event.sentAt
        }
      }
      return latest
    },

    async getVerifiedRecord(subjectId: string): Promise<StoredPhoneVerificationRecord | null> {
      const record = verifiedRecords.get(subjectId)
      return record ? { ...record } : null
    },

    async setVerifiedRecord(subjectId: string, phone: string, verifiedAt: Date): Promise<void> {
      verifiedRecords.set(subjectId, { subjectId, phone, verifiedAt })
    },
  }
}

interface ChallengeRow {
  id: string
  subject_id: string
  phone: string
  code_salt: string
  code_hash: string
  attempts: number | string
  max_attempts: number | string
  expires_at: Date | string
  created_at: Date | string
}

interface VerifiedRow {
  subject_id: string
  phone: string
  verified_at: Date | string
}

/** Normalizes a driver timestamp string or Date instance to a Date. */
function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

const ADVISORY_LOCK_SAVEPOINT = 'mol_phone_verify_lock'
const nonPostgresPools = new WeakSet<object>()

type DatabaseApiModule = typeof DatabaseApi

/** Lazily loads `@molecule/api-database` so the optional peer is never imported at module load. */
async function loadDatabaseApi(): Promise<DatabaseApiModule | null> {
  try {
    return await import('@molecule/api-database')
  } catch (_error) {
    return null
  }
}

/**
 * Detects transient/operational database errors (deadlocks, lock timeouts, canceled queries,
 * connection drops) that must NOT permanently mark a PostgreSQL pool as non-PostgreSQL.
 *
 * @param error - The error thrown while attempting `pg_advisory_xact_lock`.
 * @returns `true` if the error looks transient rather than an unsupported SQL dialect.
 */
function isTransientLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown }
  const code = err.code !== undefined ? String(err.code) : ''
  if (
    code.startsWith('40') ||
    code.startsWith('53') ||
    code.startsWith('55') ||
    code.startsWith('57') ||
    code.startsWith('08')
  ) {
    return true
  }
  const message = typeof err.message === 'string' ? err.message : ''
  return /deadlock|lock timeout|canceling statement|terminating connection|connection terminated/i.test(
    message,
  )
}

/**
 * Checks whether `pool` is the exact pool currently bonded in `@molecule/api-database`.
 *
 * @param db - Loaded `@molecule/api-database` module.
 * @param pool - Candidate database pool.
 * @returns `true` if `pool` is the bonded pool.
 */
function isBondedPoolMatch(db: DatabaseApiModule, pool: DatabasePool): boolean {
  try {
    const poolAvailable = typeof db.hasPool === 'function' ? db.hasPool() : true
    return Boolean(poolAvailable && typeof db.getPool === 'function' && db.getPool() === pool)
  } catch (_error) {
    return false
  }
}

/**
 * Best-effort acquires sorted PostgreSQL transaction-scoped advisory locks inside a savepoint.
 * Non-PostgreSQL pools (SQLite, MySQL, custom test pools) roll back to the savepoint cleanly
 * and are remembered in a `WeakSet` so the probe runs at most once per pool instance.
 * Transient errors (deadlocks, lock timeouts, connection loss) are rethrown without caching.
 *
 * @param tx - Active database transaction.
 * @param poolKey - Pool identity used for `WeakSet` dialect memoization.
 * @param sortedKeys - Deduplicated, lexicographically sorted lock keys.
 */
async function acquireAdvisoryLocks(
  tx: DatabaseTransaction,
  poolKey: object,
  sortedKeys: readonly string[],
): Promise<void> {
  if (sortedKeys.length === 0 || nonPostgresPools.has(poolKey) || typeof tx.query !== 'function') {
    return
  }

  try {
    await tx.query(`SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
    try {
      for (const key of sortedKeys) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])
      }
      await tx.query(`RELEASE SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
    } catch (lockError) {
      try {
        await tx.query(`ROLLBACK TO SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
        await tx.query(`RELEASE SAVEPOINT ${ADVISORY_LOCK_SAVEPOINT}`)
      } catch (_rollbackError) {
        // Dialect or mock pool does not support SAVEPOINT rollback/release.
      }
      if (isTransientLockError(lockError)) {
        throw lockError
      }
      nonPostgresPools.add(poolKey)
    }
  } catch (savepointError) {
    if (isTransientLockError(savepointError)) {
      throw savepointError
    }
    nonPostgresPools.add(poolKey)
  }
}

/**
 * Creates a SQL-backed {@link PhoneVerificationStore} using `@molecule/api-database`.
 * Run {@link getPhoneVerificationMigrationSql} (or {@link PHONE_VERIFICATION_MIGRATION_SQL})
 * in your database migration before using this store.
 *
 * Implements {@link PhoneVerificationStore.withLock} using database transactions and sorted
 * PostgreSQL `pg_advisory_xact_lock(hashtext($1))` locks inside a savepoint (falling back
 * cleanly on SQLite, MySQL, D1, and mock pools).
 *
 * @param options - Optional explicit pool and table prefix.
 * @returns Database-backed phone verification store.
 */
export function createDatabasePhoneVerificationStore(
  options: DatabasePhoneVerificationStoreOptions = {},
): PhoneVerificationStore {
  const prefix = validateTablePrefix(options.tablePrefix ?? 'phone_verification')
  const challengesTable = `${prefix}_challenges`
  const eventsTable = `${prefix}_events`
  const recordsTable = `${prefix}_records`
  const storeTxStorage = new AsyncLocalStorage<DatabaseTransaction>()

  const resolveExecutor = async (): Promise<DatabasePool | DatabaseConnection> => {
    const localTx = storeTxStorage.getStore()
    if (localTx) return localTx

    const db = await loadDatabaseApi()
    if (options.pool) {
      if (db && isBondedPoolMatch(db, options.pool)) {
        const activeTx =
          typeof db.getActiveTransaction === 'function' ? db.getActiveTransaction() : undefined
        if (activeTx) return activeTx
      }
      return options.pool
    }

    if (!db || typeof db.getPool !== 'function') {
      throw new Error('Database pool not configured. Call setPool() first.')
    }
    const activeTx =
      typeof db.getActiveTransaction === 'function' ? db.getActiveTransaction() : undefined
    return activeTx ?? db.getPool()
  }

  return {
    async withLock<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
      const sortedKeys = [...new Set(keys)].sort()

      const localTx = storeTxStorage.getStore()
      if (localTx && options.pool) {
        await acquireAdvisoryLocks(localTx, options.pool, sortedKeys)
        return fn()
      }

      const db = await loadDatabaseApi()
      let pool: DatabasePool | undefined = options.pool
      if (!pool && db) {
        try {
          const poolAvailable = typeof db.hasPool === 'function' ? db.hasPool() : true
          if (poolAvailable && typeof db.getPool === 'function') {
            pool = db.getPool()
          }
        } catch (_error) {
          pool = undefined
        }
      }

      if (!pool || typeof pool.transaction !== 'function') {
        return fn()
      }

      const activePool = pool
      const beginTransaction = pool.transaction.bind(pool)
      if (db && isBondedPoolMatch(db, activePool) && typeof db.withTransaction === 'function') {
        return db.withTransaction(async () => {
          const activeTx =
            typeof db.getActiveTransaction === 'function' ? db.getActiveTransaction() : undefined
          if (activeTx) {
            await acquireAdvisoryLocks(activeTx, activePool, sortedKeys)
          }
          return fn()
        })
      }

      const tx = await beginTransaction()
      let result: T
      try {
        result = await storeTxStorage.run(tx, async () => {
          await acquireAdvisoryLocks(tx, activePool, sortedKeys)
          return fn()
        })
      } catch (error) {
        try {
          await tx.rollback()
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'PhoneVerificationStore.withLock(): work failed and rollback also failed',
            { cause: rollbackError },
          )
        }
        throw error
      }
      await tx.commit()
      return result
    },

    async saveChallenge(challenge: StoredPhoneVerificationChallenge): Promise<void> {
      const executor = await resolveExecutor()
      await executor.query(`DELETE FROM ${challengesTable} WHERE subject_id = $1`, [
        challenge.subjectId,
      ])
      await executor.query(
        `INSERT INTO ${challengesTable}
          (id, subject_id, phone, code_salt, code_hash, attempts, max_attempts, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          challenge.id,
          challenge.subjectId,
          challenge.phone,
          challenge.codeSalt,
          challenge.codeHash,
          challenge.attempts,
          challenge.maxAttempts,
          challenge.expiresAt,
          challenge.createdAt,
        ],
      )
    },

    async getChallenge(subjectId: string): Promise<StoredPhoneVerificationChallenge | null> {
      const executor = await resolveExecutor()
      const result = await executor.query<ChallengeRow>(
        `SELECT id, subject_id, phone, code_salt, code_hash, attempts, max_attempts, expires_at, created_at
         FROM ${challengesTable}
         WHERE subject_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [subjectId],
      )
      const row = result.rows[0]
      if (!row) return null
      return {
        id: row.id,
        subjectId: row.subject_id,
        phone: row.phone,
        codeSalt: row.code_salt,
        codeHash: row.code_hash,
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        expiresAt: toDate(row.expires_at),
        createdAt: toDate(row.created_at),
      }
    },

    async incrementAttempts(
      challengeId: string,
      maxAttempts: number,
    ): Promise<IncrementAttemptsResult> {
      const executor = await resolveExecutor()
      const updated = await executor.query<{ attempts: number | string }>(
        `UPDATE ${challengesTable}
         SET attempts = attempts + 1
         WHERE id = $1 AND attempts < $2
         RETURNING attempts`,
        [challengeId, maxAttempts],
      )
      const row = updated.rows[0]
      if (!row) {
        try {
          await executor.query(`DELETE FROM ${challengesTable} WHERE id = $1`, [challengeId])
        } catch (_error) {
          // Best-effort cleanup when the challenge was already exhausted or concurrently deleted.
        }
        return { attempts: maxAttempts, exhausted: true }
      }
      const attempts = Number(row.attempts)
      const exhausted = attempts >= maxAttempts
      if (exhausted) {
        await executor.query(`DELETE FROM ${challengesTable} WHERE id = $1`, [challengeId])
      }
      return { attempts, exhausted }
    },

    async consumeChallenge(challengeId: string, now: Date): Promise<boolean> {
      const executor = await resolveExecutor()
      const result = await executor.query<{ id: string }>(
        `DELETE FROM ${challengesTable}
         WHERE id = $1 AND expires_at > $2
         RETURNING id`,
        [challengeId, now],
      )
      return result.rows.length > 0
    },

    async deleteChallengesForSubject(subjectId: string): Promise<void> {
      const executor = await resolveExecutor()
      await executor.query(`DELETE FROM ${challengesTable} WHERE subject_id = $1`, [subjectId])
    },

    async recordSendEvent(event: {
      subjectId: string
      phone: string
      sentAt: Date
    }): Promise<string> {
      const executor = await resolveExecutor()
      const id = randomUUID()
      await executor.query(
        `INSERT INTO ${eventsTable} (id, subject_id, phone, sent_at) VALUES ($1, $2, $3, $4)`,
        [id, event.subjectId, event.phone, event.sentAt],
      )
      return id
    },

    async deleteSendEvent(eventId: string): Promise<void> {
      const executor = await resolveExecutor()
      await executor.query(`DELETE FROM ${eventsTable} WHERE id = $1`, [eventId])
    },

    async countSendEvents(filter: {
      subjectId?: string
      phone?: string
      since: Date
    }): Promise<number> {
      const executor = await resolveExecutor()
      const clauses = ['sent_at >= $1']
      const values: unknown[] = [filter.since]
      if (filter.subjectId !== undefined) {
        values.push(filter.subjectId)
        clauses.push(`subject_id = $${values.length}`)
      }
      if (filter.phone !== undefined) {
        values.push(filter.phone)
        clauses.push(`phone = $${values.length}`)
      }
      const result = await executor.query<{ count: number | string }>(
        `SELECT COUNT(*) AS count FROM ${eventsTable} WHERE ${clauses.join(' AND ')}`,
        values,
      )
      return Number(result.rows[0]?.count ?? 0)
    },

    async getLastSendAt(subjectId: string): Promise<Date | null> {
      const executor = await resolveExecutor()
      const result = await executor.query<{ sent_at: Date | string }>(
        `SELECT sent_at FROM ${eventsTable} WHERE subject_id = $1 ORDER BY sent_at DESC LIMIT 1`,
        [subjectId],
      )
      const row = result.rows[0]
      return row ? toDate(row.sent_at) : null
    },

    async getVerifiedRecord(subjectId: string): Promise<StoredPhoneVerificationRecord | null> {
      const executor = await resolveExecutor()
      const result = await executor.query<VerifiedRow>(
        `SELECT subject_id, phone, verified_at FROM ${recordsTable} WHERE subject_id = $1`,
        [subjectId],
      )
      const row = result.rows[0]
      if (!row) return null
      return {
        subjectId: row.subject_id,
        phone: row.phone,
        verifiedAt: toDate(row.verified_at),
      }
    },

    async setVerifiedRecord(subjectId: string, phone: string, verifiedAt: Date): Promise<void> {
      const executor = await resolveExecutor()
      await executor.query(
        `INSERT INTO ${recordsTable} (subject_id, phone, verified_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (subject_id) DO UPDATE
         SET phone = EXCLUDED.phone, verified_at = EXCLUDED.verified_at`,
        [subjectId, phone, verifiedAt],
      )
    },
  }
}
