/**
 * Inside `withTransaction()` (from `@molecule/api-database`) a pool query runs
 * on the transaction's connection; a failure at a transaction boundary
 * discards the connection.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { connection, poolQuery, createPoolMock, track } = vi.hoisted(() => {
  const connection = {
    query: vi.fn(),
    execute: vi.fn(),
    destroy: vi.fn(),
    release: vi.fn(),
    beginTransaction: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
  }
  const poolQuery = vi.fn()
  const mysqlPool = {
    query: poolQuery,
    getConnection: vi.fn(async () => connection),
    end: vi.fn(),
  }
  const createPoolMock = vi.fn(() => mysqlPool)
  return { connection, poolQuery, createPoolMock, track: vi.fn() }
})
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: track,
}))
vi.mock('mysql2/promise', () => ({
  default: { createPool: createPoolMock },
  createPool: createPoolMock,
}))

import { getPool, query, setPool, withTransaction } from '@molecule/api-database'

import { createPool } from '../provider.js'

beforeEach(() => {
  vi.clearAllMocks()
  connection.query.mockResolvedValue([[], []])
  connection.execute.mockResolvedValue([[], []])
  connection.commit.mockResolvedValue(undefined)
  poolQuery.mockResolvedValue([[], []])
  setPool(createPool({ connectionString: 'mysql://localhost/test' }))
})

describe('withTransaction on mysql', () => {
  it('runs pool queries made inside it on the transaction connection', async () => {
    await withTransaction(async () => {
      await query('INSERT INTO t VALUES ($1)', [1])
    })
    expect(connection.beginTransaction).toHaveBeenCalledTimes(1)
    expect(connection.execute).toHaveBeenCalledWith('INSERT INTO t VALUES (?)', [1])
    expect(connection.commit).toHaveBeenCalledTimes(1)
    expect(poolQuery).not.toHaveBeenCalled()
  })

  it.each(['begin', 'commit', 'rollback'] as const)(
    'discards the client and reports a failed %s',
    async (operation) => {
      const failure = Object.assign(new Error('private database details'), {
        code: 'ER_LOCK_DEADLOCK',
      })
      const method = operation === 'begin' ? 'beginTransaction' : operation
      connection[method].mockRejectedValueOnce(failure)
      if (operation === 'begin') {
        await expect(getPool().transaction!()).rejects.toBe(failure)
      } else {
        const tx = await getPool().transaction!()
        await expect(tx[operation]()).rejects.toBe(failure)
        tx.release()
        if (operation === 'rollback') await expect(tx.rollback()).rejects.toBe(failure)
        else await tx.rollback()
        await expect(tx.query('SELECT 1')).rejects.toThrow(/finished/)
      }
      expect(connection.destroy).toHaveBeenCalledTimes(1)
      expect(connection.release).not.toHaveBeenCalled()
      expect(track).toHaveBeenCalledExactlyOnceWith({
        bond: 'database-mysql',
        operation,
        error: expect.objectContaining({ name: failure.code, message: '' }),
      })
    },
  )

  it('rolls back a nested prepared statement error and preserves the driver error object', async () => {
    const failure = Object.assign(new Error('duplicate private value'), { code: 'ER_DUP_ENTRY' })
    connection.execute.mockRejectedValueOnce(failure)
    await expect(
      withTransaction(() => withTransaction(() => query('SELECT $1', ['private']))),
    ).rejects.toBe(failure)
    expect(connection.beginTransaction).toHaveBeenCalledTimes(1)
    expect(connection.rollback).toHaveBeenCalledTimes(1)
    expect(connection.release).toHaveBeenCalledTimes(1)
    expect(track).toHaveBeenCalledExactlyOnceWith({
      bond: 'database-mysql',
      operation: 'query',
      error: expect.objectContaining({ name: failure.code, message: '' }),
    })
  })
})
