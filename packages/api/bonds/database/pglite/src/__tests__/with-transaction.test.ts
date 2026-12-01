/**
 * `withTransaction()` from `@molecule/api-database` on a real in-memory PGlite:
 * a raw `query()` made through the pool inside it joins the transaction (and
 * is rolled back with it) instead of waiting behind it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { query, setPool, withTransaction } from '@molecule/api-database'

import { createPool } from '../pool.js'

const trackFailure = vi.hoisted(() => vi.fn())
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: trackFailure,
}))

const pool = createPool({ dataDir: 'memory://' })

beforeAll(async () => {
  setPool(pool)
  await pool.query('CREATE TABLE notes (id TEXT PRIMARY KEY)')
})
afterAll(async () => {
  await pool.end()
})

const ids = async (): Promise<string[]> =>
  (await pool.query<{ id: string }>('SELECT id FROM notes ORDER BY id')).rows.map((r) => r.id)

describe('withTransaction on pglite', () => {
  it('refuses to leave a raw transaction open on the pool after a successful or failed statement', async () => {
    await expect(pool.exec("BEGIN; INSERT INTO notes VALUES ('stray')")).rejects.toThrow(
      /withTransaction/,
    )
    await expect(
      pool.query("BEGIN; INSERT INTO notes VALUES ('stray'); SELECT missing"),
    ).rejects.toMatchObject({ code: '42703' })
    expect(await ids()).not.toContain('stray')
  })
  it('gives exec() the same nested transaction as query() and preserves the driver SQLSTATE', async () => {
    trackFailure.mockClear()
    await expect(
      withTransaction(async () => {
        await pool.exec(
          "INSERT INTO notes VALUES ('exec-first'); INSERT INTO notes VALUES ('exec-second')",
        )
        await withTransaction(() => pool.query("INSERT INTO notes VALUES ('exec-first')"))
      }),
    ).rejects.toMatchObject({ code: '23505' })
    expect(trackFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'database-pglite',
      operation: 'query',
      error: expect.objectContaining({ name: '23505', message: '' }),
    })
    expect(await ids()).not.toContain('exec-first')
    expect(await ids()).not.toContain('exec-second')
  })

  it('surfaces a rollback reported by PostgreSQL when COMMIT follows a caught statement error', async () => {
    const tx = await pool.transaction()
    await tx.query("INSERT INTO notes VALUES ('aborted')")
    await expect(tx.query("INSERT INTO notes VALUES ('aborted')")).rejects.toMatchObject({
      code: '23505',
    })
    await expect(tx.commit()).rejects.toThrow(/rolled back/)
    expect(await ids()).not.toContain('aborted')
  })
  it('commits pool queries made inside it', async () => {
    await withTransaction(async () => {
      await query('INSERT INTO notes (id) VALUES ($1)', ['n1'])
      await query('INSERT INTO notes (id) VALUES ($1)', ['n2'])
    })
    expect(await ids()).toEqual(['n1', 'n2'])
  })

  it('rolls them back when the callback throws', async () => {
    await expect(
      withTransaction(async () => {
        await query('INSERT INTO notes (id) VALUES ($1)', ['n3'])
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await ids()).toEqual(['n1', 'n2'])
  })
})
