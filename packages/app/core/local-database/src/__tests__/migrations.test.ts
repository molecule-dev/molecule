import { describe, expect, it } from 'vitest'

import { LocalDbError } from '../errors.js'
import { type MigrationTarget, orderMigrations, runMigrations } from '../migrations.js'
import type { LocalDbMigration } from '../types.js'

function fakeTarget(start = 0, failOn?: string) {
  let version = start
  const ran: string[] = []
  const target: MigrationTarget = {
    async exec(sql) {
      if (failOn && sql.includes(failOn)) {
        throw new LocalDbError('sql', `near "${failOn}": syntax error`, { sqliteCode: 1 })
      }
      const bump = /^PRAGMA user_version = (\d+)$/.exec(sql)
      if (bump) version = Number(bump[1])
      else ran.push(sql)
      return { changes: 0, lastInsertRowId: 0 }
    },
    execMany: async () => ({ changes: 0, lastInsertRowId: 0 }),
    query: async <T extends object>() => [{ user_version: version }] as T[],
    async atomically(fn) {
      const before = { version, count: ran.length }
      try {
        return await fn()
      } catch (error) {
        version = before.version
        ran.length = before.count
        throw error
      }
    },
  }
  return { target, ran, version: () => version }
}

const steps: LocalDbMigration[] = [
  { version: 2, name: 'two', statements: ['CREATE TABLE b (x)'] },
  { version: 1, name: 'one', statements: ['CREATE TABLE a (x)', 'CREATE INDEX a_x ON a (x)'] },
]

describe('@molecule/app-local-database migrations', () => {
  it('applies every step in ascending version order on a new database', async () => {
    const db = fakeTarget()
    expect(await runMigrations(db.target, steps)).toEqual({ from: 0, to: 2, applied: [1, 2] })
    expect(db.ran).toEqual([
      'CREATE TABLE a (x)',
      'CREATE INDEX a_x ON a (x)',
      'CREATE TABLE b (x)',
    ])
    expect(db.version()).toBe(2)
  })

  it('applies only steps newer than the stored PRAGMA user_version', async () => {
    const db = fakeTarget(1)
    expect(await runMigrations(db.target, steps)).toEqual({ from: 1, to: 2, applied: [2] })
    expect(db.ran).toEqual(['CREATE TABLE b (x)'])
  })

  it('does nothing when the database is already up to date', async () => {
    const db = fakeTarget(2)
    expect(await runMigrations(db.target, steps)).toEqual({ from: 2, to: 2, applied: [] })
    expect(db.ran).toEqual([])
  })

  it('rolls back a failing step and names the step in the error', async () => {
    const db = fakeTarget(0, 'TABLE b')
    await expect(runMigrations(db.target, steps)).rejects.toMatchObject({
      code: 'sql',
      message: expect.stringContaining('Migration 2 "two" failed'),
    })
    expect(db.version()).toBe(1)
    expect(db.ran).toEqual(['CREATE TABLE a (x)', 'CREATE INDEX a_x ON a (x)'])
  })

  it('rejects a database written by a newer build with schema-too-new', async () => {
    await expect(runMigrations(fakeTarget(3).target, steps)).rejects.toMatchObject({
      code: 'schema-too-new',
    })
  })

  it('skips schema-too-new check when given an empty migration list', async () => {
    expect(await runMigrations(fakeTarget(7).target, [])).toEqual({ from: 7, to: 7, applied: [] })
  })

  it('rejects duplicate, zero, negative, and fractional migration versions', () => {
    expect(() => orderMigrations([steps[0]!, { ...steps[0]!, name: 'again' }])).toThrow(
      /Two migrations have version 2/,
    )
    expect(() => orderMigrations([{ version: 0, name: 'zero', statements: [] }])).toThrow(
      /integers from 1/,
    )
    expect(() => orderMigrations([{ version: -1, name: 'neg', statements: [] }])).toThrow(
      /integers from 1/,
    )
    expect(() => orderMigrations([{ version: 1.5, name: 'half', statements: [] }])).toThrow(
      /integers from 1/,
    )
  })
})
