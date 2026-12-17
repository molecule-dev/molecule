/**
 * Unit tests for the database store: the SQL and parameters it sends, row
 * conversion, and the errors that name a fix (no database, missing table).
 * Real databases are exercised in `integration.test.ts`.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DatabasePool, QueryResult } from '@molecule/api-database'

import { createDatabaseStore } from '../stores.js'
import { hashMagicLinkToken } from '../tokens.js'
import type { MagicLinkRecord } from '../types.js'

const NOW = new Date('2026-12-17T12:00:00.000Z')
const HASH = hashMagicLinkToken('A'.repeat(43))

/** A pool whose `query` is a mock. */
interface StubPool {
  pool: DatabasePool
  query: ReturnType<typeof vi.fn>
}

/**
 * Creates a pool whose queries resolve to `result`.
 *
 * @param result - What every query resolves to.
 * @returns The pool and its `query` mock.
 */
const stubPool = (result: QueryResult = { rows: [], rowCount: 0 }): StubPool => {
  const query = vi.fn().mockResolvedValue(result)
  const pool: DatabasePool = {
    query,
    connect: vi.fn(),
    end: vi.fn(),
  }
  return { pool, query }
}

/**
 * Awaits a promise expected to reject with an `Error`.
 *
 * @param promise - The call.
 * @returns The error.
 */
const rejection = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('expected a rejection')
}

const record: MagicLinkRecord = {
  id: '6f1c1f6e-1d2b-4c35-9d55-0a4f4b8c2e11',
  tokenHash: HASH,
  email: 'ada@example.com',
  userId: 'user-1',
  redirectTo: '/home',
  metadata: { plan: 'pro' },
  expiresAt: new Date(NOW.getTime() + 900_000),
  usedAt: null,
  createdAt: NOW,
}

describe('createDatabaseStore', () => {
  afterEach(() => {
    vi.doUnmock('@molecule/api-database')
    vi.resetModules()
  })

  it('inserts every column as a parameter, metadata as JSON text', async () => {
    const { pool, query } = stubPool({ rows: [], rowCount: 1 })

    await createDatabaseStore({ pool }).insert(record)

    expect(query).toHaveBeenCalledWith(
      'INSERT INTO magic_links (id, token_hash, email, user_id, redirect_to, metadata, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        record.id,
        HASH,
        'ada@example.com',
        'user-1',
        '/home',
        '{"plan":"pro"}',
        record.expiresAt,
        NOW,
      ],
    )
  })

  it('inserts null for absent optional columns', async () => {
    const { pool, query } = stubPool()

    await createDatabaseStore({ pool }).insert({
      ...record,
      userId: null,
      redirectTo: null,
      metadata: null,
    })

    expect(query.mock.calls[0][1]).toEqual([
      record.id,
      HASH,
      'ada@example.com',
      null,
      null,
      null,
      record.expiresAt,
      NOW,
    ])
  })

  it('consumes with one conditional UPDATE and reports whether it changed a row', async () => {
    const { pool, query } = stubPool({ rows: [], rowCount: 1 })
    const store = createDatabaseStore({ pool })

    await expect(store.consume(record.id, NOW)).resolves.toBe(true)
    expect(query).toHaveBeenCalledWith(
      'UPDATE magic_links SET used_at = $2 WHERE id = $1 AND used_at IS NULL AND expires_at > $2',
      [record.id, NOW],
    )

    query.mockResolvedValueOnce({ rows: [], rowCount: 0 })
    await expect(store.consume(record.id, NOW)).resolves.toBe(false)
    query.mockResolvedValueOnce({ rows: [], rowCount: null })
    await expect(store.consume(record.id, NOW)).resolves.toBe(false)
  })

  it('revokes unused links of an address and prunes expired ones, returning counts', async () => {
    const { pool, query } = stubPool({ rows: [], rowCount: 3 })
    const store = createDatabaseStore({ pool })

    await expect(store.deleteUnusedForEmail('ada@example.com')).resolves.toBe(3)
    expect(query).toHaveBeenLastCalledWith(
      'DELETE FROM magic_links WHERE email = $1 AND used_at IS NULL',
      ['ada@example.com'],
    )
    await expect(store.deleteExpired(NOW)).resolves.toBe(3)
    expect(query).toHaveBeenLastCalledWith('DELETE FROM magic_links WHERE expires_at <= $1', [NOW])

    query.mockResolvedValue({ rows: [], rowCount: null })
    await expect(store.deleteUnusedForEmail('ada@example.com')).resolves.toBe(0)
    await expect(store.deleteExpired(NOW)).resolves.toBe(0)
  })

  it('writes a custom table name into every statement', async () => {
    const { pool, query } = stubPool()
    const store = createDatabaseStore({ pool, tableName: 'login_links' })

    await store.insert(record)
    await store.findByTokenHash(HASH)
    await store.consume(record.id, NOW)
    await store.deleteUnusedForEmail('ada@example.com')
    await store.deleteExpired(NOW)

    for (const [sql] of query.mock.calls) {
      expect(sql).toMatch(/\blogin_links\b/)
      expect(sql).not.toMatch(/\bmagic_links\b/)
    }
  })

  it.each(['magic links', 'links; DROP TABLE users', '1links', '', 'a'.repeat(64), 'public.links'])(
    'refuses the table name %j',
    (tableName) => {
      expect(() => createDatabaseStore({ tableName })).toThrow(
        'createDatabaseStore(): tableName must be letters, digits and "_", starting with a letter or "_".',
      )
    },
  )

  describe('findByTokenHash', () => {
    it('reads a SQLite-shaped row (ISO text timestamps, JSON text metadata)', async () => {
      const { pool, query } = stubPool({
        rows: [
          {
            id: record.id,
            token_hash: HASH,
            email: 'ada@example.com',
            user_id: 'user-1',
            redirect_to: '/home',
            metadata: '{"plan":"pro"}',
            expires_at: '2026-12-17T12:15:00.000Z',
            used_at: null,
            created_at: '2026-12-17T12:00:00.000Z',
          },
        ],
        rowCount: 1,
      })

      await expect(createDatabaseStore({ pool }).findByTokenHash(HASH)).resolves.toEqual(record)
      expect(query).toHaveBeenCalledWith(
        'SELECT id, token_hash, email, user_id, redirect_to, metadata, expires_at, used_at, created_at FROM magic_links WHERE token_hash = $1',
        [HASH],
      )
    })

    it('reads a Postgres-shaped row (Date timestamps, parsed JSON metadata)', async () => {
      const usedAt = new Date(NOW.getTime() + 1000)
      const { pool } = stubPool({
        rows: [
          {
            id: record.id,
            token_hash: HASH,
            email: 'ada@example.com',
            user_id: null,
            redirect_to: null,
            metadata: { plan: 'pro' },
            expires_at: record.expiresAt,
            used_at: usedAt,
            created_at: NOW,
          },
        ],
        rowCount: 1,
      })

      await expect(createDatabaseStore({ pool }).findByTokenHash(HASH)).resolves.toEqual({
        ...record,
        userId: null,
        redirectTo: null,
        usedAt,
      })
    })

    it.each([
      ['unparseable JSON', '{not json'],
      ['a JSON array', '[1,2]'],
      ['a JSON string', '"x"'],
      ['a non-object value', 42],
    ])('drops %s metadata', async (_label, metadata) => {
      const { pool } = stubPool({
        rows: [
          {
            id: record.id,
            token_hash: HASH,
            email: 'ada@example.com',
            user_id: null,
            redirect_to: null,
            metadata,
            expires_at: record.expiresAt,
            used_at: null,
            created_at: NOW,
          },
        ],
        rowCount: 1,
      })

      await expect(createDatabaseStore({ pool }).findByTokenHash(HASH)).resolves.toMatchObject({
        metadata: null,
      })
    })

    it('returns null when no row matches', async () => {
      const { pool } = stubPool()

      await expect(createDatabaseStore({ pool }).findByTokenHash(HASH)).resolves.toBeNull()
    })

    it('returns null for a row whose hash differs in case (case-insensitive collation)', async () => {
      const { pool } = stubPool({
        rows: [{ ...record, token_hash: HASH.toUpperCase() }],
        rowCount: 1,
      })

      await expect(createDatabaseStore({ pool }).findByTokenHash(HASH)).resolves.toBeNull()
    })
  })

  describe('errors', () => {
    it.each([
      ['Postgres', 'relation "magic_links" does not exist'],
      ['SQLite', 'no such table: magic_links'],
      ['MySQL', "Table 'app.magic_links' doesn't exist"],
    ])('names the setup file when the %s table is missing', async (_label, message) => {
      const { pool, query } = stubPool()
      const driverError = new Error(message)
      query.mockRejectedValueOnce(driverError)

      const error = await rejection(createDatabaseStore({ pool }).insert(record))

      expect(error.message).toBe(
        'The "magic_links" table is missing. Copy src/__setup__/magic-links.sql from @molecule/api-magic-link-default into api/migrations/ unchanged and run your migrations.',
      )
      expect(error.cause).toBe(driverError)
    })

    it('passes other database errors through unchanged', async () => {
      const { pool, query } = stubPool()
      const otherTable = new Error('relation "users" does not exist')
      const timeout = new Error('connection timeout')
      const notAnError = { code: 'E' }
      query
        .mockRejectedValueOnce(otherTable)
        .mockRejectedValueOnce(timeout)
        .mockRejectedValueOnce(notAnError)
      const store = createDatabaseStore({ pool })

      await expect(store.deleteExpired(NOW)).rejects.toBe(otherTable)
      await expect(store.deleteExpired(NOW)).rejects.toBe(timeout)
      await expect(store.deleteExpired(NOW)).rejects.toBe(notAnError)
    })

    it('queries the bonded @molecule/api-database pool when none is passed', async () => {
      const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 2 })
      vi.doMock('@molecule/api-database', async (importOriginal) => ({
        ...(await importOriginal<Record<string, unknown>>()),
        hasPool: () => true,
        query,
      }))
      const { createDatabaseStore: create } = await import('../stores.js')

      await expect(create().deleteExpired(NOW)).resolves.toBe(2)
      expect(query).toHaveBeenCalledWith('DELETE FROM magic_links WHERE expires_at <= $1', [NOW])
    })

    it('names both fixes when no database is bonded', async () => {
      vi.doMock('@molecule/api-database', async (importOriginal) => ({
        ...(await importOriginal<Record<string, unknown>>()),
        hasPool: () => false,
      }))
      const { createDatabaseStore: create } = await import('../stores.js')

      await expect(create().insert(record)).rejects.toThrow(
        "No database is bonded, so magic links cannot be stored. Bond @molecule/api-database (setPool) before issuing links, or, for a single-process app or tests, pass createProvider({ store: createMemoryStore() }) from '@molecule/api-magic-link-default'.",
      )
    })

    it('uses an explicitly passed pool even when none is bonded', async () => {
      vi.doMock('@molecule/api-database', async (importOriginal) => ({
        ...(await importOriginal<Record<string, unknown>>()),
        hasPool: () => false,
      }))
      const { createDatabaseStore: create } = await import('../stores.js')
      const { pool, query } = stubPool({ rows: [], rowCount: 4 })

      await expect(create({ pool }).deleteExpired(NOW)).resolves.toBe(4)
      expect(query).toHaveBeenCalledTimes(1)
    })
  })
})
