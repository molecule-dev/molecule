/**
 * Integration tests: the shipped `__setup__/email-verifications.sql`, the
 * store contract and the provider end to end against real databases — SQLite
 * (`@molecule/api-database-sqlite`) and PostgreSQL (`@molecule/api-database-pglite`)
 * — through `@molecule/api-database`.
 *
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import { type DatabasePool, query, setPool, withTransaction } from '@molecule/api-database'
import {
  createMigrator as createPgliteMigrator,
  createPool as createPglitePool,
} from '@molecule/api-database-pglite'
import {
  createMigrator as createSqliteMigrator,
  createPool as createSqlitePool,
} from '@molecule/api-database-sqlite'

import { createAutoEmailVerificationStore } from '../auto-store.js'
import {
  createDatabaseEmailVerificationStore,
  DEFAULT_EMAIL_VERIFICATION_TABLE,
  getEmailVerificationMigrationSql,
} from '../database-store.js'
import { createProvider } from '../provider.js'
import { describeStoreContract } from './store-contract.js'

const SETUP_DIR = fileURLToPath(new URL('../__setup__', import.meta.url))
const SETUP_FILE = fileURLToPath(new URL('../__setup__/email-verifications.sql', import.meta.url))

/** A row as stored. */
interface Row {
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

/** A real database the store runs against. */
interface Backend {
  name: string
  start(): Promise<DatabasePool>
}

const backends: Backend[] = [
  {
    name: 'SQLite',
    async start() {
      // One in-memory database shared by the migrator and the pool.
      process.env.SQLITE_PATH = ':memory:'
      const pool = createSqlitePool()
      await createSqliteMigrator(SETUP_DIR, { namespace: 'email-verification' })()
      return pool
    },
  },
  {
    name: 'PostgreSQL (PGlite)',
    async start() {
      const pool = createPglitePool({ dataDir: 'memory://' })
      await createPgliteMigrator(SETUP_DIR, pool)()
      return pool
    },
  },
]

/**
 * SHA-256 of a token, hex.
 *
 * @param token - The raw token.
 * @returns The hex digest.
 */
const sha256 = (token: string): string => createHash('sha256').update(token).digest('hex')

/**
 * Reads every row of a table, oldest first.
 *
 * @param table - The table.
 * @returns The rows.
 */
const rowsOf = async (table: string = DEFAULT_EMAIL_VERIFICATION_TABLE): Promise<Row[]> =>
  (await query<Row>(`SELECT * FROM ${table} ORDER BY created_at, id`)).rows

/**
 * Runs every statement of a migration script one at a time.
 *
 * @param sql - The script.
 */
const runScript = async (sql: string): Promise<void> => {
  for (const statement of sql.split(';').map((part) => part.trim())) {
    if (statement) await query(statement)
  }
}

describe('setup SQL', () => {
  it('ships exactly what getEmailVerificationMigrationSql() generates', () => {
    expect(readFileSync(SETUP_FILE, 'utf8')).toBe(getEmailVerificationMigrationSql())
  })

  it('names a custom table and its indexes', () => {
    const sql = getEmailVerificationMigrationSql('account_email_tokens')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS account_email_tokens (')
    expect(sql).toContain('idx_account_email_tokens_user_id_purpose ON account_email_tokens')
    expect(sql).not.toContain('email_verifications')
  })

  it.each([
    ['SQL injection', 'email_verifications; DROP TABLE users'],
    ['a leading digit', '1tokens'],
    ['a quote', 'tokens"'],
    ['a schema dot', 'public.tokens'],
    ['empty', ''],
    ['over 63 characters', `t${'x'.repeat(63)}`],
  ])('refuses a table name with %s', (_label, table) => {
    expect(() => getEmailVerificationMigrationSql(table)).toThrow(
      /Invalid email verification table/,
    )
    expect(() => createDatabaseEmailVerificationStore({ table })).toThrow(
      /Invalid email verification table/,
    )
    expect(() => createAutoEmailVerificationStore({ table })).toThrow(
      /Invalid email verification table/,
    )
  })
})

describe.each(backends)('database store on $name', (backend) => {
  let pool: DatabasePool

  beforeAll(async () => {
    pool = await backend.start()
    setPool(pool)
  }, 60_000)

  afterAll(async () => {
    unbond('database')
    await pool.end()
  })

  afterEach(() => {
    setPool(pool)
    vi.useRealTimers()
  })

  describeStoreContract(backend.name, async () => {
    await query(`DELETE FROM ${DEFAULT_EMAIL_VERIFICATION_TABLE}`)
    return createDatabaseEmailVerificationStore()
  })

  describe('provider on the bonded pool', () => {
    const ev = createProvider()

    beforeEach(async () => {
      await query(`DELETE FROM ${DEFAULT_EMAIL_VERIFICATION_TABLE}`)
    })

    it('stores only the token hash and verifies the token once', async () => {
      const issued = await ev.issue({
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
      })

      const [row] = await rowsOf()
      expect(row).toMatchObject({
        id: issued.id,
        user_id: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
        token_hash: sha256(issued.token),
        used_at: null,
        superseded_at: null,
      })
      expect(Number(row.expires_at)).toBe(Date.parse(issued.expiresAt))
      const serialized = JSON.stringify(row, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      )
      expect(serialized).toContain(sha256(issued.token))
      expect(serialized).not.toContain(issued.token)

      await expect(ev.verify(issued.token)).resolves.toEqual({
        valid: true,
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
      })
      await expect(ev.verify(issued.token)).resolves.toEqual({ valid: false, reason: 'used' })
    })

    it('lets exactly one of many concurrent verifications succeed', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })

      const results = await Promise.all(Array.from({ length: 10 }, () => ev.verify(token)))

      expect(results.filter((result) => result.valid)).toHaveLength(1)
      expect(results.filter((result) => !result.valid && result.reason === 'used')).toHaveLength(9)
      const [row] = await rowsOf()
      expect(row.used_at).not.toBeNull()
    })

    it('supersedes the earlier link of the same user and purpose', async () => {
      const typo = await ev.issue({
        userId: 'user-1',
        email: 'ada@exmaple.com',
        purpose: 'email_change',
      })
      const fixed = await ev.issue({
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
      })

      await expect(ev.verify(typo.token)).resolves.toEqual({ valid: false, reason: 'superseded' })
      await expect(ev.verify(fixed.token)).resolves.toMatchObject({
        valid: true,
        email: 'ada@example.com',
      })
    })

    it('accepts only the newest of two pending tokens left by concurrent issues', async () => {
      // The state two concurrent issue() transactions can commit: both pending.
      const older = { token: 'o'.repeat(43), id: randomUUID(), createdAt: Date.now() - 1_000 }
      const newer = { token: 'n'.repeat(43), id: randomUUID(), createdAt: Date.now() }
      for (const [entry, email] of [
        [older, 'ada@old.example.com'],
        [newer, 'ada@new.example.com'],
      ] as const) {
        await query(
          `INSERT INTO ${DEFAULT_EMAIL_VERIFICATION_TABLE}
             (id, user_id, email, purpose, token_hash, created_at, expires_at, used_at, superseded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL)`,
          [
            entry.id,
            'user-1',
            email,
            'email_change',
            sha256(entry.token),
            entry.createdAt,
            entry.createdAt + 3_600_000,
          ],
        )
      }

      await expect(ev.verify(older.token)).resolves.toEqual({ valid: false, reason: 'superseded' })
      const olderRow = (await rowsOf()).find((row) => row.id === older.id)
      expect(olderRow).toBeDefined()
      expect(olderRow!.superseded_at).not.toBeNull()

      await expect(ev.verify(newer.token)).resolves.toMatchObject({
        valid: true,
        email: 'ada@new.example.com',
      })
    })

    it("joins the caller's transaction: a rollback undoes both the insert and the supersede", async () => {
      const first = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })

      let rolledBackToken = ''
      await expect(
        withTransaction(async () => {
          rolledBackToken = (await ev.issue({ userId: 'user-1', email: 'ada@example.com' })).token
          throw new Error('signup failed after issuing')
        }),
      ).rejects.toThrow('signup failed after issuing')

      expect(await rowsOf()).toHaveLength(1)
      await expect(ev.verify(rolledBackToken)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
      await expect(ev.verify(first.token)).resolves.toMatchObject({ valid: true })
    })

    it("commits with the caller's transaction", async () => {
      const issued = await withTransaction(() =>
        ev.issue({ userId: 'user-1', email: 'ada@example.com' }),
      )
      await expect(ev.verify(issued.token)).resolves.toMatchObject({ valid: true })
    })

    it('works on a pool without interactive transactions (Cloudflare D1)', async () => {
      const noTransactions: DatabasePool = {
        query: <T>(text: string, values?: unknown[]) => pool.query<T>(text, values),
        connect: () => pool.connect(),
        end: async () => undefined,
      }
      setPool(noTransactions)

      const first = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const second = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })

      await expect(ev.verify(first.token)).resolves.toEqual({ valid: false, reason: 'superseded' })
      await expect(ev.verify(second.token)).resolves.toMatchObject({ valid: true })
    })

    it('revokes and prunes rows', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const start = Date.now()
      const signup = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      await ev.issue({
        userId: 'user-1',
        email: 'ada@new.example.com',
        purpose: 'email_change',
      })
      await ev.issue({ userId: 'user-2', email: 'bo@example.com', ttlSeconds: 60 })
      const live = await ev.issue({ userId: 'user-3', email: 'cy@example.com' })

      await expect(ev.revokeForUser('user-1', 'email_change')).resolves.toBe(1)
      await expect(ev.verify(signup.token)).resolves.toMatchObject({ valid: true })
      await expect(ev.revokeForUser('user-1')).resolves.toBe(0)
      expect((await rowsOf()).map((row) => row.user_id).sort()).toEqual(['user-2', 'user-3'])

      vi.setSystemTime(start + 60_000)
      await expect(ev.pruneExpired()).resolves.toBe(1)
      expect((await rowsOf()).map((row) => row.user_id)).toEqual(['user-3'])
      await expect(ev.verify(live.token)).resolves.toMatchObject({ valid: true })
    })
  })

  describe('custom table', () => {
    const table = 'account_email_tokens'

    beforeAll(async () => {
      await runScript(getEmailVerificationMigrationSql(table))
    })

    it('issues into and verifies from the named table only', async () => {
      const ev = createProvider({ store: createDatabaseEmailVerificationStore({ table }) })
      const before = (await rowsOf()).length

      const { token } = await ev.issue({ userId: 'user-9', email: 'nine@example.com' })

      expect(await rowsOf(table)).toHaveLength(1)
      expect(await rowsOf()).toHaveLength(before)
      await expect(ev.verify(token)).resolves.toMatchObject({ valid: true, userId: 'user-9' })
    })
  })

  describe('auto store', () => {
    beforeEach(async () => {
      await query(`DELETE FROM ${DEFAULT_EMAIL_VERIFICATION_TABLE}`)
    })

    afterEach(() => {
      unbond('logger')
      vi.unstubAllEnvs()
      setPool(pool)
    })

    it('keeps tokens in memory until a pool is bonded, then switches to the database for good', async () => {
      unbond('database')
      const ev = createProvider()

      const inMemory = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      setPool(pool)
      expect(await rowsOf()).toHaveLength(0)

      const inDatabase = await ev.issue({ userId: 'user-2', email: 'bo@example.com' })
      expect(await rowsOf()).toHaveLength(1)
      await expect(ev.verify(inDatabase.token)).resolves.toMatchObject({ valid: true })
      // Documented: tokens issued before the database was bonded are not carried over.
      await expect(ev.verify(inMemory.token)).resolves.toEqual({ valid: false, reason: 'invalid' })

      unbond('database')
      await expect(ev.verify(inDatabase.token)).rejects.toThrow(/Database pool not configured/)
    })

    it('warns once under NODE_ENV=production while it falls back to memory', async () => {
      unbond('database')
      vi.stubEnv('NODE_ENV', 'production')
      const logger = {
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }
      bond('logger', logger)
      const ev = createProvider()

      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      await ev.verify(token)

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0][0]).toMatch(/no @molecule\/api-database pool is bonded/)
      expect(logger.warn.mock.calls[0][0]).not.toContain(token)
    })

    it('stays silent outside production', async () => {
      unbond('database')
      vi.stubEnv('NODE_ENV', 'development')
      const logger = {
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }
      bond('logger', logger)

      await createProvider().issue({ userId: 'user-1', email: 'ada@example.com' })

      expect(logger.warn).not.toHaveBeenCalled()
    })
  })
})
