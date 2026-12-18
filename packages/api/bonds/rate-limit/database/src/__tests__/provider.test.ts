import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  type DatabaseConnection,
  type DatabasePool,
  type DatabaseTransaction,
  type QueryResult,
  setPool,
  withTransaction,
} from '@molecule/api-database'
import type { RateLimitProvider } from '@molecule/api-rate-limit'

const trackFailure = vi.hoisted(() => vi.fn())
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: trackFailure,
}))

import {
  createProvider,
  getRateLimitsMigrationSql,
  normalizeRateLimitIp,
  provider as defaultProvider,
  RATE_LIMITS_MIGRATION_SQL,
} from '../provider.js'

interface StoredRow {
  key: string
  consumed: number
  windowStart: number
  windowMs: number
  max: number
  expiresAt: number
}

interface MockBackendState {
  rows: Map<string, StoredRow>
  advisoryLockTails: Map<string, Promise<void>>
}

interface MockPoolOptions {
  state?: MockBackendState
  tableName?: string
  dialect?: 'postgres' | 'sqlite'
  /** Return bigint columns as strings, matching node-postgres (`pg`). */
  stringifyBigints?: boolean
  /** Artificial async delay (ms / microtask ticks) between read and write to expose races. */
  asyncTicks?: number
  /** Disable `pool.transaction` to simulate D1 / query-only pools. */
  disableTransactions?: boolean
  /** Optional hook invoked on every executed SQL statement before handling it. */
  onQuery?: (sql: string, values?: unknown[]) => void | Promise<void>
}

interface MockDbHarness {
  pool: DatabasePool
  state: MockBackendState
  queries: Array<{ sql: string; values?: unknown[] }>
  commits: number
  rollbacks: number
  transactionsOpened: number
}

function createBackendState(): MockBackendState {
  return {
    rows: new Map<string, StoredRow>(),
    advisoryLockTails: new Map<string, Promise<void>>(),
  }
}

async function yieldTicks(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve()
  }
}

/**
 * In-memory SQL mock supporting transactions, commit/rollback snapshots,
 * savepoints, PostgreSQL `pg_advisory_xact_lock`, and SQLite dialect fallback.
 */
function createMockDb(options: MockPoolOptions = {}): MockDbHarness {
  const state = options.state ?? createBackendState()
  const table = options.tableName ?? 'rateLimits'
  const dialect = options.dialect ?? 'postgres'
  const stringifyBigints = options.stringifyBigints ?? false
  const asyncTicks = options.asyncTicks ?? 0

  const harness: MockDbHarness = {
    pool: null as unknown as DatabasePool,
    state,
    queries: [],
    commits: 0,
    rollbacks: 0,
    transactionsOpened: 0,
  }

  const formatRow = (row: StoredRow): Record<string, unknown> => ({
    key: row.key,
    consumed: row.consumed,
    windowStart: stringifyBigints ? String(row.windowStart) : row.windowStart,
    windowMs: row.windowMs,
    max: row.max,
    expiresAt: stringifyBigints ? String(row.expiresAt) : row.expiresAt,
  })

  const executeQuery = async <T = Record<string, unknown>>(
    sql: string,
    values: unknown[] | undefined,
    txContext?: {
      pendingRows: Map<string, StoredRow>
      dirtyKeys: Set<string>
      heldAdvisoryLocks: Set<string>
      advisoryReleases: Array<() => void>
      aborted: boolean
      savepointActive: boolean
      savepointSnapshot: Map<string, StoredRow> | null
    },
  ): Promise<QueryResult<T>> => {
    harness.queries.push({ sql, values })
    if (options.onQuery) {
      await options.onQuery(sql, values)
    }

    const trimmed = sql.trim()

    if (/^SAVEPOINT\s+/i.test(trimmed)) {
      if (txContext) {
        txContext.savepointActive = true
        txContext.savepointSnapshot = new Map(
          [...txContext.pendingRows.entries()].map(([k, v]) => [k, { ...v }]),
        )
      }
      return { rows: [], rowCount: 0 }
    }

    if (/^ROLLBACK TO SAVEPOINT\s+/i.test(trimmed)) {
      if (txContext) {
        txContext.aborted = false
        if (txContext.savepointSnapshot) {
          txContext.pendingRows = txContext.savepointSnapshot
        }
      }
      return { rows: [], rowCount: 0 }
    }

    if (/^RELEASE SAVEPOINT\s+/i.test(trimmed)) {
      if (txContext) {
        txContext.savepointActive = false
        txContext.savepointSnapshot = null
      }
      return { rows: [], rowCount: 0 }
    }

    if (trimmed.includes('pg_advisory_xact_lock')) {
      if (dialect === 'sqlite') {
        if (txContext) txContext.aborted = true
        throw new Error('SqliteError: no such function: pg_advisory_xact_lock')
      }
      const lockKey = String(values?.[0] ?? '')
      // PostgreSQL pg_advisory_xact_lock is re-entrant within the same session/transaction.
      if (txContext?.heldAdvisoryLocks.has(lockKey)) {
        return { rows: [{ pg_advisory_xact_lock: '' } as T], rowCount: 1 }
      }
      const prev = state.advisoryLockTails.get(lockKey) ?? Promise.resolve()
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = prev.then(() => gate)
      state.advisoryLockTails.set(lockKey, tail)
      await prev
      // Refresh non-dirty keys from committed state once lock is acquired
      // (mirrors PostgreSQL READ COMMITTED visibility after blocking on an advisory lock).
      if (txContext) {
        txContext.heldAdvisoryLocks.add(lockKey)
        for (const [k, v] of state.rows.entries()) {
          if (!txContext.dirtyKeys.has(k)) {
            txContext.pendingRows.set(k, { ...v })
          }
        }
        txContext.advisoryReleases.push(() => {
          txContext.heldAdvisoryLocks.delete(lockKey)
          release()
          if (state.advisoryLockTails.get(lockKey) === tail) {
            state.advisoryLockTails.delete(lockKey)
          }
        })
      } else {
        release()
      }
      return { rows: [{ pg_advisory_xact_lock: '' } as T], rowCount: 1 }
    }

    if (txContext?.aborted) {
      throw new Error(
        'current transaction is aborted, commands ignored until end of transaction block',
      )
    }

    const store = txContext ? txContext.pendingRows : state.rows

    if (trimmed.startsWith(`SELECT `) && trimmed.includes(`FROM "${table}" WHERE "key" = $1`)) {
      if (asyncTicks > 0) await yieldTicks(asyncTicks)
      const key = String(values?.[0] ?? '')
      const row = store.get(key)
      return {
        rows: row ? [formatRow(row) as T] : [],
        rowCount: row ? 1 : 0,
      }
    }

    if (trimmed.startsWith(`INSERT INTO "${table}"`)) {
      if (asyncTicks > 0) await yieldTicks(asyncTicks)
      const [key, consumed, windowStart, windowMs, max, expiresAt] = values as [
        string,
        number,
        number,
        number,
        number,
        number,
      ]
      store.set(key, { key, consumed, windowStart, windowMs, max, expiresAt })
      txContext?.dirtyKeys.add(key)
      return { rows: [], rowCount: 1 }
    }

    if (trimmed.startsWith(`UPDATE "${table}" SET "consumed" = $1 WHERE "key" = $2`)) {
      if (asyncTicks > 0) await yieldTicks(asyncTicks)
      const [consumed, key] = values as [number, string]
      const existing = store.get(key)
      if (!existing) return { rows: [], rowCount: 0 }
      store.set(key, { ...existing, consumed })
      txContext?.dirtyKeys.add(key)
      return { rows: [], rowCount: 1 }
    }

    if (trimmed.startsWith(`DELETE FROM "${table}" WHERE "key" = $1`)) {
      const key = String(values?.[0] ?? '')
      const existed = store.delete(key)
      txContext?.dirtyKeys.add(key)
      return { rows: [], rowCount: existed ? 1 : 0 }
    }

    if (trimmed.startsWith(`DELETE FROM "${table}" WHERE "expiresAt" <= $1`)) {
      const cutoff = Number(values?.[0] ?? 0)
      let deleted = 0
      for (const [k, row] of [...store.entries()]) {
        if (row.expiresAt <= cutoff) {
          store.delete(k)
          txContext?.dirtyKeys.add(k)
          deleted += 1
        }
      }
      return { rows: [], rowCount: deleted }
    }

    throw new Error(`Unexpected SQL in mock database: ${sql}`)
  }

  const pool: DatabasePool = {
    query: <T = Record<string, unknown>>(text: string, values?: unknown[]) =>
      executeQuery<T>(text, values),
    connect: async (): Promise<DatabaseConnection> => ({
      query: <T = Record<string, unknown>>(text: string, values?: unknown[]) =>
        executeQuery<T>(text, values),
      release: () => undefined,
    }),
    end: async () => undefined,
  }

  if (!options.disableTransactions) {
    pool.transaction = async (): Promise<DatabaseTransaction> => {
      harness.transactionsOpened += 1
      const txContext = {
        pendingRows: new Map([...state.rows.entries()].map(([k, v]) => [k, { ...v }])),
        dirtyKeys: new Set<string>(),
        heldAdvisoryLocks: new Set<string>(),
        advisoryReleases: [] as Array<() => void>,
        aborted: false,
        savepointActive: false,
        savepointSnapshot: null as Map<string, StoredRow> | null,
      }
      let finished = false
      const releaseLocks = (): void => {
        while (txContext.advisoryReleases.length > 0) {
          txContext.advisoryReleases.pop()?.()
        }
      }
      return {
        query: <T = Record<string, unknown>>(text: string, values?: unknown[]) =>
          executeQuery<T>(text, values, txContext),
        commit: async () => {
          if (finished) return
          finished = true
          harness.commits += 1
          for (const key of txContext.dirtyKeys) {
            const updated = txContext.pendingRows.get(key)
            if (updated) {
              state.rows.set(key, { ...updated })
            } else {
              state.rows.delete(key)
            }
          }
          releaseLocks()
        },
        rollback: async () => {
          if (finished) return
          finished = true
          harness.rollbacks += 1
          releaseLocks()
        },
        release: () => {
          releaseLocks()
        },
      }
    }
  }

  harness.pool = pool
  return harness
}

describe('@molecule/api-rate-limit-database', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    delete process.env.DATABASE_RATE_LIMIT_FAIL_MODE
    unbond('database')
  })

  afterEach(() => {
    process.env = originalEnv
    unbond('database')
    vi.useRealTimers()
  })

  describe('interface conformance & exports', () => {
    it('conforms to the RateLimitProvider interface and exposes pruneExpired', () => {
      const db = createMockDb()
      const p = createProvider({ pool: db.pool })
      const asCore: RateLimitProvider = p
      expect(typeof asCore.check).toBe('function')
      expect(typeof asCore.consume).toBe('function')
      expect(typeof asCore.reset).toBe('function')
      expect(typeof asCore.getRemaining).toBe('function')
      expect(typeof asCore.refund).toBe('function')
      expect(typeof asCore.configure).toBe('function')
      expect(typeof p.pruneExpired).toBe('function')
      expect(typeof defaultProvider.consume).toBe('function')
      expect(typeof defaultProvider.pruneExpired).toBe('function')
    })

    it('lazily resolves the bonded @molecule/api-database pool on first operation', async () => {
      // Creating a provider without a bonded pool does not throw.
      const lazy = createProvider({ windowMs: 60_000, max: 5 })
      const db = createMockDb()
      setPool(db.pool)

      const result = await lazy.consume('lazy-key')
      expect(result.allowed).toBe(true)
      expect(result.remaining).toBe(4)
      expect(db.state.rows.get('lazy-key')?.consumed).toBe(1)
    })

    it('exports valid migration SQL matching setup/rateLimits.sql', () => {
      expect(RATE_LIMITS_MIGRATION_SQL).toContain('CREATE TABLE IF NOT EXISTS "rateLimits"')
      expect(RATE_LIMITS_MIGRATION_SQL).toContain('"key" text PRIMARY KEY NOT NULL')
      expect(RATE_LIMITS_MIGRATION_SQL).toContain('"consumed" integer NOT NULL DEFAULT 0')
      expect(RATE_LIMITS_MIGRATION_SQL).toContain('"windowStart" bigint NOT NULL')
      expect(RATE_LIMITS_MIGRATION_SQL).toContain('"windowMs" integer NOT NULL')
      expect(RATE_LIMITS_MIGRATION_SQL).toContain('"max" integer NOT NULL')
      expect(RATE_LIMITS_MIGRATION_SQL).toContain('"expiresAt" bigint NOT NULL')
      expect(RATE_LIMITS_MIGRATION_SQL).toContain(
        'CREATE INDEX IF NOT EXISTS "rateLimits_expiresAt_index" ON "rateLimits" ("expiresAt")',
      )

      const customSql = getRateLimitsMigrationSql('custom_limits_2')
      expect(customSql).toContain('CREATE TABLE IF NOT EXISTS "custom_limits_2"')
      expect(customSql).toContain(
        'CREATE INDEX IF NOT EXISTS "custom_limits_2_expiresAt_index" ON "custom_limits_2" ("expiresAt")',
      )
    })
  })

  describe('tableName validation', () => {
    it.each([
      'rateLimits; DROP TABLE users;--',
      'rate-limits',
      '123limits',
      '',
      'rate"Limits',
      'public.rateLimits',
      'rate limits',
    ])('rejects invalid tableName %j', (badTable) => {
      expect(() => createProvider({ tableName: badTable })).toThrow(RangeError)
      expect(() => getRateLimitsMigrationSql(badTable)).toThrow(RangeError)
    })

    it('uses a validated custom tableName across all queries', async () => {
      const db = createMockDb({ tableName: 'api_rate_limits' })
      const p = createProvider({ pool: db.pool, tableName: 'api_rate_limits', max: 5 })

      await p.consume('user:1')
      await p.check('user:1')
      await p.getRemaining('user:1')
      await p.refund('user:1')
      await p.reset('user:1')
      await p.pruneExpired()

      const tableQueries = db.queries
        .map((q) => q.sql)
        .filter((sql) => sql.includes('FROM') || sql.includes('INTO') || sql.includes('UPDATE'))
      expect(tableQueries.length).toBeGreaterThanOrEqual(6)
      for (const sql of tableQueries) {
        expect(sql).toContain('"api_rate_limits"')
        expect(sql).not.toContain('"rateLimits"')
      }
    })
  })

  describe('fixed-window check, consume, getRemaining, reset, refund, configure', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'))
    })

    it('handles check() without mutating database state', async () => {
      const db = createMockDb()
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 10 })

      const fresh = await p.check('test-key')
      expect(fresh.allowed).toBe(true)
      expect(fresh.remaining).toBe(10)
      expect(fresh.total).toBe(10)
      expect(fresh.resetAt).toEqual(new Date(Date.now() + 60_000))
      expect(fresh.retryAfter).toBeUndefined()
      expect(db.state.rows.size).toBe(0)

      for (let i = 0; i < 10; i += 1) {
        await p.consume('test-key')
      }
      const exhausted = await p.check('test-key')
      expect(exhausted.allowed).toBe(false)
      expect(exhausted.remaining).toBe(0)
      expect(exhausted.retryAfter).toBe(60)
    })

    it('consumes tokens, rejects without mutating when exceeded, and handles stringified PG bigints', async () => {
      const db = createMockDb({ stringifyBigints: true })
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 10 })

      const first = await p.consume('test-key', 4)
      expect(first.allowed).toBe(true)
      expect(first.remaining).toBe(6)
      expect(first.total).toBe(10)
      expect(first.retryAfter).toBeUndefined()

      const second = await p.consume('test-key', 4)
      expect(second.allowed).toBe(true)
      expect(second.remaining).toBe(2)

      const queryCountBeforeDenied = db.queries.filter((q) => q.sql.startsWith('INSERT')).length
      const denied = await p.consume('test-key', 5)
      expect(denied.allowed).toBe(false)
      expect(denied.remaining).toBe(2)
      expect(denied.total).toBe(10)
      expect(denied.retryAfter).toBe(60)
      // Denied consume must not mutate the database row.
      expect(db.queries.filter((q) => q.sql.startsWith('INSERT')).length).toBe(
        queryCountBeforeDenied,
      )
      expect(db.state.rows.get('test-key')?.consumed).toBe(8)
    })

    it('resets the bucket automatically once the window expires', async () => {
      const db = createMockDb()
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 3 })

      await p.consume('k', 3)
      expect((await p.consume('k')).allowed).toBe(false)
      expect(await p.getRemaining('k')).toBe(0)

      vi.advanceTimersByTime(60_000)
      expect(await p.getRemaining('k')).toBe(3)
      const afterExpiry = await p.consume('k', 1)
      expect(afterExpiry.allowed).toBe(true)
      expect(afterExpiry.remaining).toBe(2)
      expect(db.state.rows.get('k')?.consumed).toBe(1)
    })

    it('rejects invalid cost, limits, and pruneIntervalMs with RangeError before touching DB', async () => {
      const db = createMockDb()
      expect(() => createProvider({ pool: db.pool, windowMs: 0 })).toThrow(RangeError)
      expect(() => createProvider({ pool: db.pool, max: -1 })).toThrow(RangeError)
      expect(() => createProvider({ pool: db.pool, pruneIntervalMs: -1 })).toThrow(RangeError)

      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 10 })
      expect(() => p.configure({ windowMs: 0, max: 10 })).toThrow(RangeError)
      expect(() => p.configure({ windowMs: 1_000, max: NaN })).toThrow(RangeError)

      for (const badCost of [0, -1, NaN, Infinity, 0.5]) {
        await expect(p.consume('k', badCost)).rejects.toThrow(RangeError)
      }
      await expect(p.consume('k', 1, { windowMs: 0 })).rejects.toThrow(RangeError)
      await expect(p.consume('k', 1, { max: -2 })).rejects.toThrow(RangeError)
      for (const badRefund of [NaN, Infinity, 1.5]) {
        await expect(p.refund('k', badRefund)).rejects.toThrow(RangeError)
      }

      expect(db.queries).toHaveLength(0)
      expect(trackFailure).not.toHaveBeenCalled()
    })

    it('supports refund(), reset(), and configure() with keyPrefix', async () => {
      const db = createMockDb()
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 10 })

      await p.consume('key-a', 5)
      await p.consume('key-b', 7)

      await p.refund('key-a', 2)
      expect(await p.getRemaining('key-a')).toBe(7)
      expect(await p.getRemaining('key-b')).toBe(3)

      // Floors at zero, ignores non-positive cost and unknown keys.
      await p.refund('key-a', 99)
      expect(await p.getRemaining('key-a')).toBe(10)
      await p.refund('key-a', 0)
      await p.refund('key-a', -3)
      await p.refund('unknown-key')
      expect(db.state.rows.has('unknown-key')).toBe(false)

      // Reset clears only target key.
      await p.reset('key-b')
      expect(await p.getRemaining('key-b')).toBe(10)
      expect(db.state.rows.has('key-b')).toBe(false)

      // keyPrefix namespaces all operations.
      p.configure({ windowMs: 30_000, max: 5, keyPrefix: 'api' })
      await p.consume('key-c', 2)
      expect(db.state.rows.has('api:key-c')).toBe(true)
      expect(await p.getRemaining('key-c')).toBe(3)
      p.configure({ windowMs: 30_000, max: 5, keyPrefix: undefined })
      expect(await p.getRemaining('key-c')).toBe(5)
    })
  })

  describe('per-bucket windowMs and max persistence (B1 invariants)', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'))
    })

    it('persists per-call windowMs/max and honors them in check(), getRemaining(), and refund() after the global window passes', async () => {
      const db = createMockDb({ stringifyBigints: true })
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 100 })
      const longOpts = { windowMs: 900_000, max: 5 }

      const startMs = Date.now()
      const first = await p.consume('long-window', 1, longOpts)
      expect(first.allowed).toBe(true)
      expect(first.remaining).toBe(4)
      expect(first.total).toBe(5)
      expect(first.resetAt).toEqual(new Date(startMs + 900_000))

      // Unrelated key still uses global defaults (no global mutation).
      const other = await p.consume('normal-route')
      expect(other.total).toBe(100)
      expect(other.remaining).toBe(99)

      // Advance 61s: past the 60s global window, still well inside the 15-minute bucket window.
      vi.advanceTimersByTime(61_000)

      // check() and getRemaining() MUST use the bucket's stored windowMs/max and MUST NOT delete it.
      const checked = await p.check('long-window')
      expect(checked.allowed).toBe(true)
      expect(checked.total).toBe(5)
      expect(checked.remaining).toBe(4)
      expect(checked.resetAt).toEqual(new Date(startMs + 900_000))
      expect(await p.getRemaining('long-window')).toBe(4)
      expect(db.state.rows.has('long-window')).toBe(true)
      expect(db.queries.filter((q) => q.sql.startsWith('DELETE'))).toHaveLength(0)

      // refund() MUST succeed within the bucket's own 15-minute window and preserve stored window/max.
      await p.refund('long-window', 1)
      const afterRefundCheck = await p.check('long-window')
      expect(afterRefundCheck.total).toBe(5)
      expect(afterRefundCheck.remaining).toBe(5)

      const afterRefundConsume = await p.consume('long-window', 1, longOpts)
      expect(afterRefundConsume.allowed).toBe(true)
      expect(afterRefundConsume.remaining).toBe(4)
      expect(afterRefundConsume.total).toBe(5)
      expect(afterRefundConsume.resetAt).toEqual(new Date(startMs + 900_000))

      // Advance past the full 15-minute window: refund() is now a no-op and budget resets.
      vi.advanceTimersByTime(900_000)
      const beforeExpiredRefund = { ...db.state.rows.get('long-window')! }
      await p.refund('long-window', 1)
      expect(db.state.rows.get('long-window')).toEqual(beforeExpiredRefund)
      expect(await p.getRemaining('long-window')).toBe(100)
    })
  })

  describe('IPv6 /64 and IPv4-mapped IPv6 normalization', () => {
    it('normalizes IPv6 /64 prefixes and ::ffff: IPv4-mapped addresses by default', async () => {
      expect(normalizeRateLimitIp('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
      expect(normalizeRateLimitIp('[2001:db8:1:2:ffff::99]')).toBe('2001:db8:1:2::/64')
      expect(normalizeRateLimitIp('::ffff:203.0.113.5')).toBe('203.0.113.5')
      expect(normalizeRateLimitIp('198.51.100.7')).toBe('198.51.100.7')
      expect(normalizeRateLimitIp('user:abc')).toBe('user:abc')

      const db = createMockDb()
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 2 })

      expect((await p.consume('login:ip:2001:db8:1:2::1')).remaining).toBe(1)
      expect((await p.consume('login:ip:2001:db8:1:2::2')).remaining).toBe(0)
      expect((await p.consume('login:ip:2001:db8:1:2::dead:beef')).allowed).toBe(false)
      expect((await p.consume('login:ip:2001:db8:1:3::1')).allowed).toBe(true)

      expect((await p.consume('webhook:mailgun:203.0.113.5')).remaining).toBe(1)
      expect((await p.consume('webhook:mailgun:::ffff:203.0.113.5')).remaining).toBe(0)
      expect((await p.consume('webhook:mailgun:203.0.113.5')).allowed).toBe(false)

      const exactDb = createMockDb()
      const exact = createProvider({
        pool: exactDb.pool,
        windowMs: 60_000,
        max: 1,
        normalizeIpv6Prefix: false,
      })
      expect((await exact.consume('login:ip:2001:db8:1:2::1')).allowed).toBe(true)
      expect((await exact.consume('login:ip:2001:db8:1:2::2')).allowed).toBe(true)
    })
  })

  describe('multi-instance concurrency, advisory locking, and deadlock safety', () => {
    it('enforces exact cap with zero overshoot across concurrent replicas using PostgreSQL advisory locks', async () => {
      const sharedState = createBackendState()
      // Two distinct pools simulating two separate Node replicas sharing one PostgreSQL server.
      const replicaDbA = createMockDb({ state: sharedState, dialect: 'postgres', asyncTicks: 3 })
      const replicaDbB = createMockDb({ state: sharedState, dialect: 'postgres', asyncTicks: 3 })
      const replicaA = createProvider({ pool: replicaDbA.pool, windowMs: 60_000, max: 5 })
      const replicaB = createProvider({ pool: replicaDbB.pool, windowMs: 60_000, max: 5 })

      const calls = Array.from({ length: 20 }, (_, i) =>
        (i % 2 === 0 ? replicaA : replicaB).consume('login:1.2.3.4'),
      )
      const results = await Promise.all(calls)

      const allowed = results.filter((r) => r.allowed)
      const denied = results.filter((r) => !r.allowed)
      expect(allowed).toHaveLength(5)
      expect(denied).toHaveLength(15)
      expect(sharedState.rows.get('login:1.2.3.4')?.consumed).toBe(5)

      const allLockQueries = [...replicaDbA.queries, ...replicaDbB.queries].filter((q) =>
        q.sql.includes('pg_advisory_xact_lock'),
      )
      expect(allLockQueries).toHaveLength(20)
      for (const q of allLockQueries) {
        expect(q.sql).toBe('SELECT pg_advisory_xact_lock(hashtext($1))')
        expect(q.values).toEqual(['molecule:ratelimit:login:1.2.3.4'])
      }
    })

    it('falls back cleanly via SAVEPOINT on SQLite/non-PG pools, caches the pool, and serializes in-process', async () => {
      const db = createMockDb({ dialect: 'sqlite', asyncTicks: 3 })
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 4 })

      const results = await Promise.all(
        Array.from({ length: 12 }, () => p.consume('sqlite:race-key')),
      )

      expect(results.filter((r) => r.allowed)).toHaveLength(4)
      expect(results.filter((r) => !r.allowed)).toHaveLength(8)
      expect(db.state.rows.get('sqlite:race-key')?.consumed).toBe(4)

      // Only the very first call probed pg_advisory_xact_lock and rolled back to savepoint.
      const advisoryProbes = db.queries.filter((q) => q.sql.includes('pg_advisory_xact_lock'))
      const savepointRollbacks = db.queries.filter((q) => q.sql.startsWith('ROLLBACK TO SAVEPOINT'))
      expect(advisoryProbes).toHaveLength(1)
      expect(savepointRollbacks).toHaveLength(1)
      expect(db.commits).toBe(12)
      expect(db.rollbacks).toBe(0)
    })

    it('does NOT cache a PostgreSQL pool as non-PG on transient lock errors (deadlock/timeout)', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      let failLockOnce = true
      const db = createMockDb({
        dialect: 'postgres',
        onQuery: (sql) => {
          if (sql.includes('pg_advisory_xact_lock') && failLockOnce) {
            failLockOnce = false
            const err = Object.assign(new Error('deadlock detected'), { code: '40P01' })
            throw err
          }
        },
      })
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 5 })

      try {
        await expect(p.consume('pg-transient')).rejects.toThrow('deadlock detected')
        expect(db.rollbacks).toBe(1)
        expect(trackFailure).toHaveBeenCalledWith(
          expect.objectContaining({
            bond: 'rate-limit-database',
            operation: 'consume',
          }),
        )

        // Second call MUST still invoke pg_advisory_xact_lock (pool was NOT poisoned in WeakSet).
        const second = await p.consume('pg-transient')
        expect(second.allowed).toBe(true)
        const lockQueries = db.queries.filter((q) => q.sql.includes('pg_advisory_xact_lock'))
        expect(lockQueries).toHaveLength(2)
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('joins an enclosing withTransaction() without opening a nested tx or taking the in-process mutex', async () => {
      const db = createMockDb({ dialect: 'postgres' })
      setPool(db.pool)
      const p = createProvider({ windowMs: 60_000, max: 5 })

      // Commit case: joins the single outer transaction.
      await withTransaction(async () => {
        const res = await p.consume('tx-key', 2)
        expect(res.allowed).toBe(true)
        expect(res.remaining).toBe(3)
        expect(await p.getRemaining('tx-key')).toBe(3)
        await p.refund('tx-key', 1)
        expect(await p.getRemaining('tx-key')).toBe(4)
      })
      expect(db.transactionsOpened).toBe(1)
      expect(db.commits).toBe(1)
      expect(db.state.rows.get('tx-key')?.consumed).toBe(1)

      // Rollback case: throwing inside enclosing withTransaction rolls back the rate-limit write too.
      await expect(
        withTransaction(async () => {
          await p.consume('tx-key', 3)
          expect(await p.getRemaining('tx-key')).toBe(1)
          throw new Error('outer tx failed')
        }),
      ).rejects.toThrow('outer tx failed')
      expect(db.transactionsOpened).toBe(2)
      expect(db.rollbacks).toBe(1)
      expect(db.state.rows.get('tx-key')?.consumed).toBe(1)
    })

    it('avoids AB-BA deadlocks by skipping the in-process mutex when getActiveTransaction() is active', async () => {
      // Simulate a single-connection DB (SQLite):
      // 1. Caller B opens an enclosing withTransaction(), holding the single DB connection.
      // 2. Caller A starts p.consume('shared') outside any tx, acquires the in-process mutex,
      //    and blocks inside pool.transaction() waiting for Caller B's transaction to commit.
      // 3. Caller B now calls p.consume('shared') inside its active transaction.
      //    If Caller B tried to take the in-process mutex, A and B would AB-BA deadlock!
      const db = createMockDb({ dialect: 'sqlite' })
      const baseTransaction = db.pool.transaction!
      let txLocked = false
      const txWaiters: Array<() => void> = []
      let notifyCallerAWaiting!: () => void
      const callerAWaiting = new Promise<void>((resolve) => {
        notifyCallerAWaiting = resolve
      })

      db.pool.transaction = async () => {
        if (txLocked) {
          notifyCallerAWaiting()
          await new Promise<void>((resolve) => txWaiters.push(resolve))
        }
        txLocked = true
        const tx = await baseTransaction()
        const releaseDbLock = (): void => {
          txLocked = false
          txWaiters.shift()?.()
        }
        return {
          ...tx,
          commit: async () => {
            try {
              await tx.commit()
            } finally {
              releaseDbLock()
            }
          },
          rollback: async () => {
            try {
              await tx.rollback()
            } finally {
              releaseDbLock()
            }
          },
        }
      }

      setPool(db.pool)
      const p = createProvider({ windowMs: 60_000, max: 5 })

      let notifyTxStarted!: () => void
      const txStarted = new Promise<void>((resolve) => {
        notifyTxStarted = resolve
      })

      // Caller B opens withTransaction() first and holds the single DB connection.
      const callerBPromise = withTransaction(async () => {
        notifyTxStarted()
        // Wait until Caller A has acquired the in-process mutex and is blocked on pool.transaction().
        await callerAWaiting

        // Caller B calls consume('shared') inside its active transaction — must NOT deadlock.
        const resB = await p.consume('shared', 2)
        expect(resB.allowed).toBe(true)
        expect(resB.remaining).toBe(3)
      })

      // Caller A runs OUTSIDE any transaction context: takes in-process mutex, blocks on pool.transaction().
      await txStarted
      const callerAPromise = p.consume('shared', 1)

      const [, resA] = await Promise.all([callerBPromise, callerAPromise])
      expect(resA.allowed).toBe(true)
      expect(db.state.rows.get('shared')?.consumed).toBe(3)
    })

    it('serializes query-only pools (no pool.transaction, e.g. D1) in-process with zero overshoot', async () => {
      const db = createMockDb({ disableTransactions: true, asyncTicks: 2 })
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 3 })

      const results = await Promise.all(Array.from({ length: 10 }, () => p.consume('d1-key')))
      expect(results.filter((r) => r.allowed)).toHaveLength(3)
      expect(results.filter((r) => !r.allowed)).toHaveLength(7)
      expect(db.state.rows.get('d1-key')?.consumed).toBe(3)
    })
  })

  describe('failMode, rollback, and trackBondFailure telemetry', () => {
    it('fails closed by default: rolls back, calls trackBondFailure, logs error without leaking keys, and rethrows', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const dbError = new Error('connection terminated unexpectedly')
      const secretKey = 'user:sensitive-email@example.com'

      try {
        const db = createMockDb({
          onQuery: (sql) => {
            if (
              sql.startsWith('INSERT') ||
              sql.startsWith('SELECT "consumed"') ||
              sql.startsWith('DELETE')
            ) {
              throw dbError
            }
          },
        })
        const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 10 })

        await expect(p.check(secretKey)).rejects.toBe(dbError)
        await expect(p.consume(secretKey)).rejects.toBe(dbError)
        await expect(p.getRemaining(secretKey)).rejects.toBe(dbError)
        await expect(p.reset(secretKey)).rejects.toBe(dbError)
        await expect(p.refund(secretKey)).rejects.toBe(dbError)

        // Both consume() and refund() rolled back their transactions.
        expect(db.rollbacks).toBe(2)
        expect(db.commits).toBe(0)

        expect(trackFailure.mock.calls.map(([arg]) => arg)).toEqual([
          { bond: 'rate-limit-database', operation: 'check', error: dbError },
          { bond: 'rate-limit-database', operation: 'consume', error: dbError },
          { bond: 'rate-limit-database', operation: 'getRemaining', error: dbError },
          { bond: 'rate-limit-database', operation: 'reset', error: dbError },
          { bond: 'rate-limit-database', operation: 'refund', error: dbError },
        ])

        for (const [message] of errorSpy.mock.calls) {
          expect(String(message)).not.toContain(secretKey)
        }
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('fails open when failMode is "open" while still reporting trackBondFailure and rolling back', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const dbError = new Error('database unavailable')

      try {
        const db = createMockDb({
          onQuery: (sql) => {
            if (sql.startsWith('SELECT "consumed"') || sql.startsWith('DELETE')) {
              throw dbError
            }
          },
        })
        const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 10, failMode: 'open' })

        const checkRes = await p.check('k')
        expect(checkRes.allowed).toBe(true)
        expect(checkRes.remaining).toBe(10)
        expect(checkRes.total).toBe(10)

        const consumeRes = await p.consume('k', 2)
        expect(consumeRes.allowed).toBe(true)
        expect(consumeRes.remaining).toBe(10)

        // Even when failing open, a cost exceeding the configured max is still not admitted.
        const oversizedRes = await p.consume('k', 11)
        expect(oversizedRes.allowed).toBe(false)
        expect(oversizedRes.retryAfter).toBe(60)

        expect(await p.getRemaining('k')).toBe(10)
        await expect(p.reset('k')).resolves.toBeUndefined()
        await expect(p.refund('k')).resolves.toBeUndefined()

        expect(db.rollbacks).toBe(3)
        expect(trackFailure).toHaveBeenCalledTimes(6)
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('honors DATABASE_RATE_LIMIT_FAIL_MODE=open dynamically when failMode option is unset', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const dbError = new Error('database unreachable')
      const db = createMockDb({
        onQuery: (sql) => {
          if (sql.startsWith('SELECT "consumed"')) throw dbError
        },
      })
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 5 })

      try {
        await expect(p.consume('k')).rejects.toBe(dbError)

        process.env.DATABASE_RATE_LIMIT_FAIL_MODE = 'open'
        const openResult = await p.consume('k')
        expect(openResult.allowed).toBe(true)
        expect(openResult.remaining).toBe(5)
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('reports malformed database rows as operational errors', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const malformedPool: DatabasePool = {
        query: async <T = Record<string, unknown>>() => ({
          rows: [
            { consumed: 'bad', windowStart: 0, windowMs: 60_000, max: 10, expiresAt: 60_000 } as T,
          ],
          rowCount: 1,
        }),
        connect: async () => ({
          query: async () => ({ rows: [], rowCount: 0 }),
          release: () => undefined,
        }),
        end: async () => undefined,
      }
      const p = createProvider({ pool: malformedPool, windowMs: 60_000, max: 10 })

      try {
        await expect(p.check('bad-row')).rejects.toThrow('Invalid rate-limit bucket row')
        expect(trackFailure).toHaveBeenCalledWith(
          expect.objectContaining({ bond: 'rate-limit-database', operation: 'check' }),
        )
      } finally {
        errorSpy.mockRestore()
      }
    })
  })

  describe('expired row pruning', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'))
    })

    it('pruneExpired() removes only expired rows and returns deleted count', async () => {
      const db = createMockDb()
      const p = createProvider({ pool: db.pool, windowMs: 60_000, max: 10, pruneIntervalMs: 0 })

      await p.consume('short-key', 1, { windowMs: 10_000, max: 5 })
      await p.consume('long-key', 1, { windowMs: 300_000, max: 5 })

      vi.advanceTimersByTime(15_000)

      const removed = await p.pruneExpired()
      expect(removed).toBe(1)
      expect(db.state.rows.has('short-key')).toBe(false)
      expect(db.state.rows.has('long-key')).toBe(true)
    })

    it('pruneExpired() is non-fatal on DB errors and reports trackBondFailure', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const pruneErr = new Error('lock wait timeout')
      const db = createMockDb({
        onQuery: (sql) => {
          if (sql.includes('WHERE "expiresAt" <= $1')) throw pruneErr
        },
      })
      const p = createProvider({ pool: db.pool })

      try {
        await expect(p.pruneExpired()).resolves.toBe(0)
        expect(trackFailure).toHaveBeenCalledWith({
          bond: 'rate-limit-database',
          operation: 'pruneExpired',
          error: pruneErr,
        })
        expect(warnSpy).toHaveBeenCalled()
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('lazily prunes expired rows after pruneIntervalMs without leaving dangling timers and stays non-fatal on prune error', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let failPrune = false
      const db = createMockDb({
        onQuery: (sql) => {
          if (failPrune && sql.includes('WHERE "expiresAt" <= $1')) {
            throw new Error('transient prune failure')
          }
        },
      })
      const p = createProvider({
        pool: db.pool,
        windowMs: 10_000,
        max: 5,
        pruneIntervalMs: 30_000,
      })

      try {
        await p.consume('stale-key')
        expect(db.queries.filter((q) => q.sql.includes('"expiresAt" <= $1'))).toHaveLength(0)

        // Advance past both bucket expiry (10s) and prune interval (30s).
        vi.advanceTimersByTime(35_000)
        await p.consume('fresh-key')

        expect(db.queries.filter((q) => q.sql.includes('"expiresAt" <= $1'))).toHaveLength(1)
        expect(db.state.rows.has('stale-key')).toBe(false)
        expect(db.state.rows.has('fresh-key')).toBe(true)

        // Even when a lazy prune fails, consume() still succeeds.
        failPrune = true
        vi.advanceTimersByTime(35_000)
        const res = await p.consume('fresh-key')
        expect(res.allowed).toBe(true)
        expect(trackFailure).toHaveBeenCalledWith(
          expect.objectContaining({
            bond: 'rate-limit-database',
            operation: 'pruneExpired',
          }),
        )

        // No background setInterval / setTimeout timers are left active.
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        warnSpy.mockRestore()
      }
    })
  })
})
