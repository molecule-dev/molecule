/**
 * `SQLITE_PATH=:memory:` is one database for the process: the migrations a server runs at boot and
 * the pool it then serves from see the same tables.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { setPool, withTransaction } from '@molecule/api-database'

import { closeDefaultPool, pool as defaultPool, store } from '../index.js'
import { createMigrator } from '../migrator.js'
import { createPool } from '../pool.js'

let workDir: string
let migrationsDir: string
let previous: string | undefined

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'mol-sqlite-memory-'))
  migrationsDir = join(workDir, 'migrations')
  mkdirSync(migrationsDir)
  writeFileSync(
    join(migrationsDir, '001_users.sql'),
    'CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);',
  )
  previous = process.env.SQLITE_PATH
  process.env.SQLITE_PATH = ':memory:'
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  if (previous === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = previous
  rmSync(workDir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('serves the tables the migrations created when SQLITE_PATH is :memory:', async () => {
  // OLD MUSTFAIL: the migrator and the pool each opened their own :memory: connection, so a
  // server started with SQLITE_PATH=:memory: answered "no such table: users" right after
  // "Migrations complete" (harness scaffold eval, 2026-11-26).
  await createMigrator(migrationsDir)()
  const pool = createPool()
  try {
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', ['u1', 'a@example.com'])
    expect((await pool.query('SELECT email FROM users')).rows).toEqual([{ email: 'a@example.com' }])
  } finally {
    await pool.end()
  }
})

it('cleans up an explicit migration transaction before running the next file', async () => {
  writeFileSync(
    join(migrationsDir, '002_bad.sql'),
    `
    BEGIN;
    INSERT INTO users VALUES ('discard', NULL);
    INSERT INTO missing VALUES (1);
    COMMIT;
  `,
  )
  writeFileSync(join(migrationsDir, '003_good.sql'), "INSERT INTO users VALUES ('keep', NULL);")
  await expect(createMigrator(migrationsDir)()).rejects.toMatchObject({
    errors: [expect.objectContaining({ code: 'SQLITE_ERROR' })],
  })
  const pool = createPool()
  try {
    expect((await pool.query('SELECT id FROM users')).rows).toEqual([{ id: 'keep' }])
    const tx = await pool.transaction!()
    await tx.rollback()
  } finally {
    await pool.end()
  }
})

it('wraps files containing transaction keywords in a multiline literal atomically', async () => {
  writeFileSync(
    join(migrationsDir, '002_bad.sql'),
    `
    INSERT INTO users VALUES ('discard', 'one
    BEGIN two');
    INSERT INTO missing VALUES (1);
  `,
  )
  await expect(createMigrator(migrationsDir)()).rejects.toThrow(/002_bad/)
  const pool = createPool()
  try {
    expect((await pool.query('SELECT * FROM users')).rows).toEqual([])
  } finally {
    await pool.end()
  }
})

it('isolates queries from a second pool sharing the configured in-memory connection', async () => {
  const first = createPool()
  const second = createPool()
  try {
    await first.query('CREATE TABLE entries (id INTEGER)')
    const tx = await first.transaction!()
    await tx.query('INSERT INTO entries VALUES (1)')
    const outside = second.query('INSERT INTO entries VALUES (2)')
    await tx.rollback()
    await outside
    expect((await first.query('SELECT * FROM entries')).rows).toEqual([{ id: 2 }])
    await first.end()
    expect((await second.query('SELECT * FROM entries')).rows).toEqual([{ id: 2 }])
  } finally {
    await first.end()
    await second.end()
  }
})

it('preserves transaction atomicity when recording an explicitly wrapped migration fails', async () => {
  await createMigrator(migrationsDir)()
  const pool = createPool()
  try {
    await pool.query(`CREATE TRIGGER reject_ledger BEFORE INSERT ON _molecule_migrations
      BEGIN SELECT RAISE(FAIL, 'ledger unavailable'); END`)
    writeFileSync(
      join(migrationsDir, '002_explicit.sql'),
      "/* header */ BEGIN IMMEDIATE; INSERT INTO users VALUES ('discard', NULL); COMMIT;",
    )
    await expect(createMigrator(migrationsDir)()).rejects.toThrow(/ledger unavailable/)
    expect((await pool.query('SELECT * FROM users')).rows).toEqual([])
  } finally {
    await pool.end()
  }
})

it('rejects an interior COMMIT before any migration writes', async () => {
  writeFileSync(
    join(migrationsDir, '002_partial.sql'),
    "BEGIN; INSERT INTO users VALUES ('discard', NULL); COMMIT; SELECT * FROM missing;",
  )
  await expect(createMigrator(migrationsDir)()).rejects.toThrow(/only at the end/)
  const pool = createPool()
  try {
    expect((await pool.query('SELECT * FROM users')).rows).toEqual([])
  } finally {
    await pool.end()
  }
})

it('preserves migration SQL inside literals and rejects missing tables named already exists', async () => {
  const literal = 'ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;'
  writeFileSync(
    join(migrationsDir, '002_text.sql'),
    `INSERT INTO users VALUES ('u', '${literal}');`,
  )
  writeFileSync(join(migrationsDir, '003_bad.sql'), 'SELECT * FROM "already exists";')
  await expect(createMigrator(migrationsDir)()).rejects.toThrow(/no such table: already exists/)
  const pool = createPool()
  try {
    expect((await pool.query('SELECT email FROM users')).rows).toEqual([{ email: literal }])
  } finally {
    await pool.end()
  }
})

it('starts an empty in-memory database once the pool that held it closes', async () => {
  await createMigrator(migrationsDir)()
  await createPool().end()
  const next = createPool()
  try {
    await expect(next.query('SELECT * FROM users')).rejects.toThrow(/no such table/)
  } finally {
    await next.end()
  }
})

it('keeps a pool that names its own :memory: path private', async () => {
  // Counterexample: a caller that passes the path itself (a test's throwaway pool) still gets a
  // database of its own.
  await createMigrator(migrationsDir)()
  const own = createPool({ path: ':memory:' })
  const configured = createPool()
  try {
    await expect(own.query('SELECT * FROM users')).rejects.toThrow(/no such table/)
    expect((await configured.query('SELECT count(*) AS n FROM users')).rows).toEqual([{ n: 0 }])
  } finally {
    await own.end()
    await configured.end()
  }
})

it('keeps the active default pool on failed shutdown and rebinds the store on successful shutdown', async () => {
  setPool(defaultPool)
  try {
    await createMigrator(migrationsDir)()
    await withTransaction(async () => {
      await store.create('users', { id: 'one' })
      await expect(closeDefaultPool()).rejects.toThrow()
      expect(await store.count('users')).toBe(1)
    })
    await closeDefaultPool()
    await createMigrator(migrationsDir)()
    expect(await store.count('users')).toBe(0)
  } finally {
    await closeDefaultPool()
  }
})
