/**
 * Inside `withTransaction()` (from `@molecule/api-database`) a pool query runs
 * on the transaction's client, so the CRUD helpers are part of the
 * transaction instead of committing on their own; outside it they use the pool.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { client, clientQuery, poolQuery, PoolClass, track } = vi.hoisted(() => {
  const clientQuery = vi.fn()
  const poolQuery = vi.fn()
  const client = {
    query: clientQuery,
    release: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    getTransactionStatus: vi.fn(() => 'I'),
  }
  const pgPool = {
    query: poolQuery,
    connect: vi.fn(async () => client),
    end: vi.fn(),
    on: vi.fn(),
  }
  const PoolClass = vi.fn(function () {
    return pgPool
  })
  return { client, clientQuery, poolQuery, PoolClass, track: vi.fn() }
})
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: track,
}))
vi.mock('pg', () => ({ default: { Pool: PoolClass }, Pool: PoolClass }))

import { getPool, query, setPool, withTransaction } from '@molecule/api-database'

import { createPool } from '../index.js'

beforeEach(() => {
  vi.clearAllMocks()
  clientQuery.mockReset().mockResolvedValue({ rows: [], rowCount: 0 })
  poolQuery.mockReset().mockResolvedValue({ rows: [], rowCount: 0 })
  setPool(createPool({ connectionString: 'postgres://localhost/test' }))
})

describe('withTransaction on postgresql', () => {
  it('discards a standalone connection if the server still reports an open transaction', async () => {
    client.getTransactionStatus.mockReturnValueOnce('T').mockReturnValueOnce('T')
    await expect(query('BEGIN')).rejects.toThrow(/withTransaction/)
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true)
  })
  it('returns the last result of a parameterless multi-statement string', async () => {
    clientQuery.mockResolvedValueOnce([
      { rows: [], rowCount: null },
      { rows: [{ id: 2 }], rowCount: 1 },
    ])
    await expect(query('SELECT 1; SELECT 2 AS id')).resolves.toMatchObject({
      rows: [{ id: 2 }],
      rowCount: 1,
    })
  })
  it.each(['BEGIN', 'COMMIT', 'ROLLBACK'] as const)(
    'discards a session after a failed %s and preserves its SQLSTATE',
    async (command) => {
      const failure = Object.assign(new Error('private driver detail'), { code: '08006' })
      if (command === 'BEGIN') {
        clientQuery.mockRejectedValueOnce(failure)
        await expect(getPool().transaction!()).rejects.toBe(failure)
      } else {
        const tx = await getPool().transaction!()
        clientQuery.mockRejectedValueOnce(failure)
        await expect(command === 'COMMIT' ? tx.commit() : tx.rollback()).rejects.toBe(failure)
        if (command === 'ROLLBACK') await expect(tx.rollback()).rejects.toBe(failure)
        else await tx.rollback()
        tx.release()
        await expect(tx.query('SELECT 1')).rejects.toThrow(/finished/)
      }
      expect(client.release).toHaveBeenCalledExactlyOnceWith(true)
      expect(track).toHaveBeenCalledExactlyOnceWith({
        bond: 'database-postgresql',
        operation: command.toLowerCase(),
        error: expect.objectContaining({ name: failure.code, message: '' }),
      })
    },
  )

  it('reports an aborted transaction when the server answers COMMIT with ROLLBACK', async () => {
    const tx = await getPool().transaction!()
    clientQuery.mockResolvedValueOnce({ command: 'ROLLBACK' })
    await expect(tx.commit()).rejects.toThrow(/aborted transaction/)
  })

  it('passes PostgreSQL literals, nested comments, JSON operators and casts through unchanged', async () => {
    const sql = `SELECT '$4', $x$?$2$x$, col::jsonb ? $1::text /* /* $8 */ $7 */ -- $6`
    await withTransaction(() => query(sql, ['key']))
    expect(clientQuery).toHaveBeenCalledWith(sql, ['key'])
  })
  it('runs pool queries made inside it on the transaction client', async () => {
    await withTransaction(async () => {
      await query('INSERT INTO t VALUES ($1)', [1])
    })
    expect(clientQuery.mock.calls.map((c) => c[0])).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES ($1)',
      'COMMIT',
    ])
    expect(poolQuery).not.toHaveBeenCalled()
  })

  it('rolls back on a throw, and later queries use the pool again', async () => {
    await expect(
      withTransaction(async () => {
        await query('INSERT INTO t VALUES ($1)', [2])
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(clientQuery.mock.calls.map((c) => c[0])).toEqual([
      'BEGIN',
      'INSERT INTO t VALUES ($1)',
      'ROLLBACK',
    ])
    await query('SELECT 1')
    expect(clientQuery).toHaveBeenCalledWith('SELECT 1', undefined)
    expect(client.release).toHaveBeenCalledTimes(2)
  })
})
