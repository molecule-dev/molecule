import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { type DatabasePool, setPool, withTransaction } from '@molecule/api-database'

import { createPool } from '../pool.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

describe('SQLite public pool conformance', () => {
  let directory: string
  let pool: DatabasePool

  beforeEach(async () => {
    vi.resetAllMocks()
    directory = mkdtempSync(join(tmpdir(), 'sqlite-conformance-'))
    pool = createPool({ path: join(directory, 'db') })
    setPool(pool)
    await pool.query('CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT UNIQUE)')
    await pool.query(
      'CREATE TABLE child (parent INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',
    )
  })

  afterEach(async () => {
    await pool.end()
    rmSync(directory, { recursive: true, force: true })
  })

  it('sets the file WAL, foreign key and five-second busy timeout pragmas', async () => {
    expect((await pool.query('PRAGMA journal_mode')).rows).toEqual([{ journal_mode: 'wal' }])
    expect((await pool.query('PRAGMA foreign_keys')).rows).toEqual([{ foreign_keys: 1 }])
    expect((await pool.query('PRAGMA busy_timeout')).rows).toEqual([{ timeout: 5000 }])
    const disabled = createPool({ path: ':memory:', foreignKeys: false, walMode: false })
    try {
      expect((await disabled.query('PRAGMA foreign_keys')).rows).toEqual([{ foreign_keys: 0 }])
    } finally {
      await disabled.end()
    }
  })

  it('abandons raw checked-out transactions before other work runs, then drains for shutdown', async () => {
    await expect(pool.query('BEGIN')).rejects.toThrow(/connect/)
    const connection = await pool.connect()
    await connection.query('BEGIN')
    await connection.query("INSERT INTO parent VALUES (1, 'abandoned')")
    const outside = pool.query("INSERT INTO parent VALUES (2, 'outside') RETURNING id")
    const closing = pool.end()
    await expect(pool.query('SELECT 1')).rejects.toThrow(/ended/)
    await expect(connection.query('SELECT id FROM parent')).resolves.toMatchObject({
      rows: [{ id: 1 }],
    })
    connection.release()
    await expect(connection.query('DELETE FROM parent')).rejects.toThrow(/released/)
    await expect(outside).resolves.toMatchObject({ rows: [{ id: 2 }] })
    await closing
    const reopened = createPool({ path: join(directory, 'db') })
    try {
      expect((await reopened.query('SELECT id FROM parent')).rows).toEqual([{ id: 2 }])
    } finally {
      await reopened.end()
    }
  })

  it('returns DML rows and counts while preserving placeholders in SQL data', async () => {
    const insert = await pool.query(
      "INSERT INTO parent VALUES ($2, '$1''?') /* $3 */ RETURNING id, label AS [col$1]",
      ['unused-first', 4],
    )
    expect(insert).toEqual({ rows: [{ id: 4, col$1: "$1'?" }], rowCount: 1 })
    expect(await pool.query("UPDATE parent SET label = 'RETURNING' RETURNING label")).toEqual({
      rows: [{ label: 'RETURNING' }],
      rowCount: 1,
    })
    expect(await pool.query('DELETE FROM parent WHERE id = $1 RETURNING id', [4])).toEqual({
      rows: [{ id: 4 }],
      rowCount: 1,
    })
    expect(await pool.query('DELETE FROM parent RETURNING id')).toEqual({ rows: [], rowCount: 0 })
  })

  it('rolls back a failed deferred commit before letting another write run', async () => {
    const tx = await pool.transaction!()
    await tx.query('INSERT INTO parent VALUES (1, $1)', ['temporary'])
    await tx.query('INSERT INTO child VALUES (99)')
    const queued = pool.query('INSERT INTO parent VALUES (2, $1)', ['permanent'])
    await expect(tx.commit()).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })
    await queued
    expect((await pool.query('SELECT id FROM parent')).rows).toEqual([{ id: 2 }])
    expect((await pool.query('SELECT * FROM child')).rows).toEqual([])
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-sqlite',
      operation: 'commit',
      error: expect.objectContaining({ name: 'SQLITE_CONSTRAINT_FOREIGNKEY', message: '' }),
    })
  })

  it('preserves the original constraint class and code through RETURNING', async () => {
    await pool.query('INSERT INTO parent VALUES (1, $1)', ['sensitive label'])
    await expect(
      pool.query('INSERT INTO parent VALUES (2, $1) RETURNING id', ['sensitive label']),
    ).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_UNIQUE', name: 'SqliteError' })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-sqlite',
      operation: 'query',
      error: expect.objectContaining({ name: 'SQLITE_CONSTRAINT_UNIQUE', message: '' }),
    })
  })

  it('rolls back abandoned work and prevents a stale handle from touching its successor', async () => {
    const first = await pool.transaction!()
    await first.query('INSERT INTO parent VALUES (1, NULL)')
    first.release()
    const second = await pool.transaction!()
    await second.query('INSERT INTO parent VALUES (2, NULL)')
    await expect(first.query('DELETE FROM parent')).rejects.toThrow(/no longer active/)
    await expect(first.commit()).rejects.toThrow(/no longer active/)
    await first.rollback()
    first.release()
    await second.commit()
    expect((await pool.query('SELECT id FROM parent')).rows).toEqual([{ id: 2 }])
  })

  it('never runs another transaction statement in autocommit after SQLite rolls back', async () => {
    await expect(
      withTransaction(async () => {
        await pool.query("INSERT INTO parent VALUES (1, 'one')")
        await expect(
          pool.query("INSERT OR ROLLBACK INTO parent VALUES (1, 'duplicate')"),
        ).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' })
        await pool.query("INSERT INTO parent VALUES (3, 'must not escape')")
      }),
    ).rejects.toThrow(/no longer active/)
    expect((await pool.query('SELECT * FROM parent')).rows).toEqual([])
  })

  it('refuses a second manual BEGIN in the active callback, and nested helpers still join it', async () => {
    await expect(
      withTransaction(async () => {
        await expect(pool.transaction!()).rejects.toThrow(/Already inside/)
        await withTransaction(async () => {
          await pool.query("INSERT INTO parent VALUES (1, 'nested')")
        })
        throw new Error('cancel both')
      }),
    ).rejects.toThrow('cancel both')
    expect((await pool.query('SELECT * FROM parent')).rows).toEqual([])
  })
})
