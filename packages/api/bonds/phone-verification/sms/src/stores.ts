/**
 * In-memory and `@molecule/api-database` persistence stores for phone verification.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import type { DatabasePool } from '@molecule/api-database'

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

/**
 * Creates a SQL-backed {@link PhoneVerificationStore} using `@molecule/api-database`.
 * Run {@link getPhoneVerificationMigrationSql} (or {@link PHONE_VERIFICATION_MIGRATION_SQL})
 * in your database migration before using this store.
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

  const resolvePool = async (): Promise<DatabasePool> => {
    if (options.pool) return options.pool
    const { getPool } = await import('@molecule/api-database')
    return getPool()
  }

  return {
    async saveChallenge(challenge: StoredPhoneVerificationChallenge): Promise<void> {
      const pool = await resolvePool()
      await pool.query(`DELETE FROM ${challengesTable} WHERE subject_id = $1`, [
        challenge.subjectId,
      ])
      await pool.query(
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
      const pool = await resolvePool()
      const result = await pool.query<ChallengeRow>(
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
      const pool = await resolvePool()
      const updated = await pool.query<{ attempts: number | string }>(
        `UPDATE ${challengesTable}
         SET attempts = attempts + 1
         WHERE id = $1 AND attempts < $2
         RETURNING attempts`,
        [challengeId, maxAttempts],
      )
      const row = updated.rows[0]
      if (!row) {
        try {
          await pool.query(`DELETE FROM ${challengesTable} WHERE id = $1`, [challengeId])
        } catch (_error) {
          // Best-effort cleanup when the challenge was already exhausted or concurrently deleted.
        }
        return { attempts: maxAttempts, exhausted: true }
      }
      const attempts = Number(row.attempts)
      const exhausted = attempts >= maxAttempts
      if (exhausted) {
        await pool.query(`DELETE FROM ${challengesTable} WHERE id = $1`, [challengeId])
      }
      return { attempts, exhausted }
    },

    async consumeChallenge(challengeId: string, now: Date): Promise<boolean> {
      const pool = await resolvePool()
      const result = await pool.query<{ id: string }>(
        `DELETE FROM ${challengesTable}
         WHERE id = $1 AND expires_at > $2
         RETURNING id`,
        [challengeId, now],
      )
      return result.rows.length > 0
    },

    async deleteChallengesForSubject(subjectId: string): Promise<void> {
      const pool = await resolvePool()
      await pool.query(`DELETE FROM ${challengesTable} WHERE subject_id = $1`, [subjectId])
    },

    async recordSendEvent(event: {
      subjectId: string
      phone: string
      sentAt: Date
    }): Promise<string> {
      const pool = await resolvePool()
      const id = randomUUID()
      await pool.query(
        `INSERT INTO ${eventsTable} (id, subject_id, phone, sent_at) VALUES ($1, $2, $3, $4)`,
        [id, event.subjectId, event.phone, event.sentAt],
      )
      return id
    },

    async deleteSendEvent(eventId: string): Promise<void> {
      const pool = await resolvePool()
      await pool.query(`DELETE FROM ${eventsTable} WHERE id = $1`, [eventId])
    },

    async countSendEvents(filter: {
      subjectId?: string
      phone?: string
      since: Date
    }): Promise<number> {
      const pool = await resolvePool()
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
      const result = await pool.query<{ count: number | string }>(
        `SELECT COUNT(*) AS count FROM ${eventsTable} WHERE ${clauses.join(' AND ')}`,
        values,
      )
      return Number(result.rows[0]?.count ?? 0)
    },

    async getLastSendAt(subjectId: string): Promise<Date | null> {
      const pool = await resolvePool()
      const result = await pool.query<{ sent_at: Date | string }>(
        `SELECT sent_at FROM ${eventsTable} WHERE subject_id = $1 ORDER BY sent_at DESC LIMIT 1`,
        [subjectId],
      )
      const row = result.rows[0]
      return row ? toDate(row.sent_at) : null
    },

    async getVerifiedRecord(subjectId: string): Promise<StoredPhoneVerificationRecord | null> {
      const pool = await resolvePool()
      const result = await pool.query<VerifiedRow>(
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
      const pool = await resolvePool()
      await pool.query(
        `INSERT INTO ${recordsTable} (subject_id, phone, verified_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (subject_id) DO UPDATE
         SET phone = EXCLUDED.phone, verified_at = EXCLUDED.verified_at`,
        [subjectId, phone, verifiedAt],
      )
    },
  }
}
