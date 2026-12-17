/**
 * The database-bond conformance cases (`packages/api/bonds/database/conformance/
 * pool-contract.ts`, the contract every SQL bond runs), exercised on the Turso
 * pool against a Hrana server backed by a real SQLite engine.
 *
 * Declared for Turso as: interactive transactions, native `?` parameters,
 * no dollar quoting, `RETURNING` supported, and the shared SQLite-dialect store.
 */
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DatabaseConnection, DatabasePool, QueryResult } from '@molecule/api-database'
import { setPool, withTransaction } from '@molecule/api-database'

import { createPool } from '../pool.js'
import { createStore } from '../store.js'
import { createHranaServer, type HranaServer } from './hrana-server.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

describe('Turso pool conformance (Hrana server over real SQLite)', () => {
  const table = 'bond_test_' + randomUUID().replaceAll('-', '')
  const savedEnv = { url: process.env.TURSO_DATABASE_URL, token: process.env.TURSO_AUTH_TOKEN }
  let server: HranaServer
  let pool: DatabasePool

  beforeAll(async () => {
    server = createHranaServer({ token: 'contract-token' })
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(server.handle))
    process.env.TURSO_DATABASE_URL = 'libsql://contract-org.turso.io'
    process.env.TURSO_AUTH_TOKEN = 'contract-token'
    pool = createPool()
    await pool.query(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`)
  })

  beforeEach(async () => {
    setPool(pool)
    await pool.query(`DELETE FROM ${table}`)
  })

  afterAll(async () => {
    try {
      await pool.query(`DROP TABLE ${table}`)
    } finally {
      await pool.end()
      server.close()
      vi.unstubAllGlobals()
      if (savedEnv.url === undefined) delete process.env.TURSO_DATABASE_URL
      else process.env.TURSO_DATABASE_URL = savedEnv.url
      if (savedEnv.token === undefined) delete process.env.TURSO_AUTH_TOKEN
      else process.env.TURSO_AUTH_TOKEN = savedEnv.token
    }
  })

  const insert = (id: number): Promise<QueryResult> =>
    pool.query(`INSERT INTO ${table} (id) VALUES ($1)`, [id])
  const rows = async (): Promise<{ id: number }[]> =>
    (await pool.query<{ id: number }>(`SELECT id FROM ${table} ORDER BY id`)).rows

  const checkBinding = async (connection: Pick<DatabaseConnection, 'query'>): Promise<void> => {
    const result = await connection.query(
      `SELECT id, 'it''s $9 ? ::text' AS marker FROM ${table}
        WHERE id >= $2 /* ? $6 */ AND id < $1 -- $5 ?
        AND id <> $1`,
      [3, 2],
    )
    expect(result.rows).toEqual([{ id: 2, marker: "it's $9 ? ::text" }])
    expect(result.rowCount).toBe(1)
  }

  it('binds only SQL parameters on the pool and on a checked-out connection', async () => {
    await pool.query(`INSERT INTO ${table} VALUES (1), (2), (3)`)
    await checkBinding(pool)
    const connection = await pool.connect()
    try {
      await checkBinding(connection)
    } finally {
      connection.release()
    }
  })

  it('binds a native question parameter alongside literal and commented question marks', async () => {
    await insert(7)
    const result = await pool.query(
      `SELECT '?' AS marker, id FROM ${table} WHERE /* ? */ id = ?`,
      [7],
    )
    expect(result.rows).toEqual([{ marker: '?', id: 7 }])
  })

  it('returns the affected rows and their count for insert, update and delete', async () => {
    const inserted = await pool.query(`INSERT INTO ${table} VALUES ($1) RETURNING id`, [4])
    expect(inserted).toMatchObject({ rows: [{ id: 4 }], rowCount: 1 })
    const updated = await pool.query(
      `UPDATE ${table} SET id = $1 WHERE id = $2 RETURNING id`,
      [6, 4],
    )
    expect(updated).toMatchObject({ rows: [{ id: 6 }], rowCount: 1 })
    const deletion = `DELETE FROM ${table} WHERE id = $1 RETURNING id`
    expect(await pool.query(deletion, [6])).toMatchObject({ rows: [{ id: 6 }], rowCount: 1 })
    expect(await pool.query(deletion, [6])).toMatchObject({ rows: [], rowCount: 0 })
  })

  it('does not cache a column that only existed in a rolled-back transaction', async () => {
    const name = table + '_schema'
    const store = createStore(pool)
    const failure = new Error('cancel schema change')
    await pool.query(`CREATE TABLE ${name} (label TEXT)`)
    try {
      await expect(
        withTransaction(async () => {
          await pool.query(`ALTER TABLE ${name} ADD COLUMN id TEXT`)
          const inserted = await store.create<{ id: string }>(name, { label: 'temporary' })
          expect(inserted.data?.id).toBeTypeOf('string')
          throw failure
        }),
      ).rejects.toBe(failure)
      expect((await store.create(name, { label: 'permanent' })).data).toEqual({
        label: 'permanent',
      })
    } finally {
      await pool.query(`DROP TABLE ${name}`)
    }
  })

  it('rolls back nested and outer writes on callback failure and accepts the next transaction', async () => {
    const failure = new Error('cancel both writes')
    await expect(
      withTransaction(async () => {
        await insert(1)
        await withTransaction(async () => {
          await insert(2)
          throw failure
        })
      }),
    ).rejects.toBe(failure)
    expect(await rows()).toEqual([])
    await withTransaction(() => insert(3))
    expect(await rows()).toEqual([{ id: 3 }])
  })

  it('abandons an unfinished transaction without exposing its writes or reusing its handle', async () => {
    if (!pool.transaction) throw new Error('This provider declares interactive transactions')
    const tx = await pool.transaction()
    await tx.query(`INSERT INTO ${table} VALUES ($1)`, [1])
    tx.release()
    try {
      await expect(tx.query(`INSERT INTO ${table} VALUES (2)`)).rejects.toThrow()
      await expect(tx.commit()).rejects.toThrow()
      await withTransaction(() => insert(3))
      expect(await rows()).toEqual([{ id: 3 }])
    } finally {
      await tx.rollback()
    }
  })

  it('releases a connection with an open manual transaction without leaking its writes', async () => {
    const connection = await pool.connect()
    try {
      await connection.query('BEGIN')
      await connection.query(`INSERT INTO ${table} VALUES ($1)`, [8])
    } finally {
      connection.release()
    }
    await expect(connection.query('SELECT 1')).rejects.toThrow()
    await withTransaction(() => insert(9))
    expect(await rows()).toEqual([{ id: 9 }])
  })
})
