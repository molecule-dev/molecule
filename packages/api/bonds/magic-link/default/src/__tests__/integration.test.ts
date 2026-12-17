/**
 * Integration tests: the shipped `__setup__/magic-links.sql` and every
 * provider method against real databases — SQLite
 * (`@molecule/api-database-sqlite`) and Postgres
 * (`@molecule/api-database-pglite`) — through `@molecule/api-database`.
 *
 * @module
 */

import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { type DatabasePool, type DataStore, query, setPool, setStore } from '@molecule/api-database'
import {
  createMigrator as createPgliteMigrator,
  createPool as createPglitePool,
  createStore as createPgliteStore,
} from '@molecule/api-database-pglite'
import {
  createMigrator as createSqliteMigrator,
  createPool as createSqlitePool,
  createStore as createSqliteStore,
} from '@molecule/api-database-sqlite'

import { createProvider, provider as defaultProvider } from '../provider.js'
import { createDatabaseStore } from '../stores.js'
import { hashMagicLinkToken } from '../tokens.js'

const SETUP_DIR = fileURLToPath(new URL('../__setup__', import.meta.url))

/** A real database the provider runs against. */
interface Backend {
  name: string
  start(): Promise<{ pool: DatabasePool; store: DataStore }>
}

const backends: Backend[] = [
  {
    name: 'SQLite',
    async start() {
      // One in-memory database shared by the migrator and the pool.
      process.env.SQLITE_PATH = ':memory:'
      const pool = createSqlitePool()
      await createSqliteMigrator(SETUP_DIR, { namespace: 'magic-links' })()
      return { pool, store: createSqliteStore(pool) }
    },
  },
  {
    name: 'Postgres (PGlite)',
    async start() {
      const pool = createPglitePool({ dataDir: 'memory://' })
      await createPgliteMigrator(SETUP_DIR, pool)()
      return { pool, store: createPgliteStore(pool) }
    },
  },
]

/** A `magic_links` row as stored. */
interface MagicLinkRow {
  id: string
  token_hash: string
  email: string
  user_id: string | null
  redirect_to: string | null
  metadata: string | null
  expires_at: string | Date
  used_at: string | Date | null
  created_at: string | Date
}

/**
 * Reads every stored row.
 *
 * @returns The rows.
 */
const allRows = async (): Promise<MagicLinkRow[]> => {
  return (await query<MagicLinkRow>('SELECT * FROM magic_links')).rows
}

/**
 * Converts a stored timestamp to epoch milliseconds.
 *
 * @param value - A `Date` or ISO text.
 * @returns The milliseconds.
 */
const millis = (value: string | Date): number => new Date(value).getTime()

describe.each(backends)('default magic-link provider on $name', (backend) => {
  let pool: DatabasePool
  const magicLinks = createProvider()

  beforeAll(async () => {
    const started = await backend.start()
    pool = started.pool
    setPool(started.pool)
    setStore(started.store)
  }, 60_000)

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await query('DELETE FROM magic_links')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stores the hash of the token and never the token', async () => {
    const before = Date.now()
    const issued = await magicLinks.issue({
      email: '  Ada@Example.COM ',
      userId: 'user-1',
      redirectTo: '/settings?tab=billing',
      metadata: { plan: 'pro' },
    })

    const rows = await allRows()
    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(JSON.stringify(row)).not.toContain(issued.token)
    expect(row).toMatchObject({
      id: issued.id,
      token_hash: hashMagicLinkToken(issued.token),
      email: 'ada@example.com',
      user_id: 'user-1',
      redirect_to: '/settings?tab=billing',
      metadata: '{"plan":"pro"}',
      used_at: null,
    })
    expect(millis(row.expires_at)).toBe(millis(issued.expiresAt))
    expect(millis(row.expires_at) - millis(row.created_at)).toBe(900_000)
    expect(millis(row.created_at)).toBeGreaterThanOrEqual(before)
  })

  it('verifies once and answers used afterwards', async () => {
    const issued = await magicLinks.issue({
      email: 'ada@example.com',
      userId: 'user-1',
      redirectTo: '/home',
      metadata: { plan: 'pro', note: "'); DROP TABLE magic_links; --" },
    })

    await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toEqual({
      valid: true,
      id: issued.id,
      email: 'ada@example.com',
      userId: 'user-1',
      redirectTo: '/home',
      metadata: { plan: 'pro', note: "'); DROP TABLE magic_links; --" },
    })
    await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toEqual({
      valid: false,
      reason: 'used',
    })
    const [row] = await allRows()
    expect(row.used_at).not.toBeNull()
  })

  it('lets exactly one of many concurrent calls consume a token', async () => {
    const issued = await magicLinks.issue({ email: 'ada@example.com' })

    const results = await Promise.all(
      Array.from({ length: 8 }, () => magicLinks.verifyAndConsume(issued.token)),
    )

    expect(results.filter((result) => result.valid)).toHaveLength(1)
    expect(results.filter((result) => !result.valid)).toEqual(
      Array.from({ length: 7 }, () => ({ valid: false, reason: 'used' })),
    )
  })

  it('consumes a row once at the SQL level', async () => {
    const issued = await magicLinks.issue({ email: 'ada@example.com' })
    const store = createDatabaseStore({ pool })
    const now = new Date()

    await expect(store.consume(issued.id, now)).resolves.toBe(true)
    await expect(store.consume(issued.id, now)).resolves.toBe(false)
  })

  it('does not consume a row at or past its expiry at the SQL level', async () => {
    const issued = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })
    const store = createDatabaseStore({ pool })

    await expect(store.consume(issued.id, new Date(issued.expiresAt))).resolves.toBe(false)
    await expect(store.consume(issued.id, new Date(millis(issued.expiresAt) + 1))).resolves.toBe(
      false,
    )
    await expect(store.consume(issued.id, new Date(millis(issued.expiresAt) - 1))).resolves.toBe(
      true,
    )
  })

  it('answers expired after the lifetime, used for a consumed link, and prunes both', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'))
    const unused = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })
    const used = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })
    const live = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 3600 })
    await magicLinks.verifyAndConsume(used.token)

    vi.setSystemTime(new Date('2026-12-17T12:01:00.000Z'))
    await expect(magicLinks.verifyAndConsume(unused.token)).resolves.toEqual({
      valid: false,
      reason: 'expired',
    })
    await expect(magicLinks.verifyAndConsume(used.token)).resolves.toEqual({
      valid: false,
      reason: 'used',
    })

    await expect(magicLinks.pruneExpired()).resolves.toBe(2)
    await expect(magicLinks.verifyAndConsume(unused.token)).resolves.toEqual({
      valid: false,
      reason: 'invalid',
    })
    await expect(magicLinks.verifyAndConsume(used.token)).resolves.toEqual({
      valid: false,
      reason: 'invalid',
    })
    await expect(magicLinks.verifyAndConsume(live.token)).resolves.toMatchObject({ valid: true })
  })

  it('caps the lifetime at one hour', async () => {
    const issued = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 86_400 })

    const [row] = await allRows()
    expect(millis(row.expires_at) - millis(row.created_at)).toBe(3_600_000)
    expect(millis(issued.expiresAt)).toBe(millis(row.expires_at))
  })

  it('revokes only the unused links of the normalized address', async () => {
    const first = await magicLinks.issue({ email: 'ada@example.com' })
    const used = await magicLinks.issue({ email: 'ada@example.com' })
    const other = await magicLinks.issue({ email: 'grace@example.com' })
    await magicLinks.verifyAndConsume(used.token)

    await expect(magicLinks.revokeForEmail('ADA@example.com')).resolves.toBe(1)
    await expect(magicLinks.revokeForEmail('ada@example.com')).resolves.toBe(0)

    await expect(magicLinks.verifyAndConsume(first.token)).resolves.toEqual({
      valid: false,
      reason: 'invalid',
    })
    await expect(magicLinks.verifyAndConsume(used.token)).resolves.toEqual({
      valid: false,
      reason: 'used',
    })
    await expect(magicLinks.verifyAndConsume(other.token)).resolves.toMatchObject({ valid: true })
  })

  it('works as the exported default provider on the bonded pool', async () => {
    const issued = await defaultProvider.issue({ email: 'ada@example.com' })

    await expect(defaultProvider.verifyAndConsume(issued.token)).resolves.toEqual({
      valid: true,
      id: issued.id,
      email: 'ada@example.com',
    })
  })

  it('works on an explicitly passed pool', async () => {
    const explicit = createProvider({ store: createDatabaseStore({ pool }) })
    const issued = await explicit.issue({ email: 'ada@example.com' })

    await expect(explicit.verifyAndConsume(issued.token)).resolves.toMatchObject({ valid: true })
  })

  it('names the setup file when the table is missing', async () => {
    const missing = createProvider({ store: createDatabaseStore({ tableName: 'missing_links' }) })

    await expect(missing.issue({ email: 'ada@example.com' })).rejects.toThrow(
      'The "missing_links" table is missing. Copy src/__setup__/magic-links.sql from @molecule/api-magic-link-default into api/migrations/ unchanged and run your migrations.',
    )
  })
})
