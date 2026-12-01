/**
 * Migration runner against the REAL embedded DuckDB engine: temp migration
 * directories, real files, real ledger rows.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { DatabasePool } from '@molecule/api-database'

import {
  applyMigrations,
  createMigrator,
  type MigratablePool,
  MIGRATION_LEDGER,
} from '../migrator.js'
import { createPool } from '../pool.js'
import type { DuckdbConfig } from '../types.js'

let dir: string
let migrations: string
let dbPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mol-duckdb-mig-'))
  migrations = join(dir, 'migrations')
  await mkdir(migrations, { recursive: true })
  dbPath = join(dir, 'app.duckdb')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/**
 * Narrows a `DatabasePool` to the interactive-transaction shape the migration
 * runner needs. The core interface marks `transaction()` optional because not
 * every bond supports it; this bond's `createPool()` always installs it, and
 * the runtime check keeps that guarantee honest.
 */
function isMigratablePool(pool: DatabasePool): pool is MigratablePool {
  return typeof pool.transaction === 'function'
}

/**
 * Creates this bond's pool and checks it satisfies `MigratablePool`.
 *
 * @param config - The pool configuration (path, resource limits, timeout).
 * @returns The pool, typed for the migration runner.
 */
function createMigratablePool(config?: DuckdbConfig): MigratablePool {
  const pool = createPool(config)
  if (!isMigratablePool(pool)) {
    throw new Error('DuckDB createPool() did not provide transaction()')
  }
  return pool
}

describe('applyMigrations', () => {
  it('applies new files in lexical order and records each in the ledger', async () => {
    await writeFile(
      join(migrations, '0001_init.sql'),
      'CREATE TABLE a (x INT); INSERT INTO a VALUES (1);',
    )
    await writeFile(join(migrations, '0002_more.sql'), 'CREATE TABLE b (y VARCHAR);')
    const pool = createMigratablePool({ path: dbPath })
    await applyMigrations(pool, migrations)
    const rows = await pool.query<{ file: string }>(
      `SELECT file FROM "${MIGRATION_LEDGER}" ORDER BY file`,
    )
    expect(rows.rows.map((r) => r.file)).toEqual(['0001_init.sql', '0002_more.sql'])
    expect((await pool.query<{ n: number }>('SELECT count(*) AS n FROM a')).rows[0]!.n).toBe(1)
    await pool.end()
  })

  it('applies a file only once', async () => {
    await writeFile(
      join(migrations, '0001_seed.sql'),
      'CREATE TABLE s (x INT); INSERT INTO s VALUES (1);',
    )
    const pool = createMigratablePool({ path: dbPath })
    await applyMigrations(pool, migrations)
    await applyMigrations(pool, migrations)
    expect((await pool.query<{ n: number }>('SELECT count(*) AS n FROM s')).rows[0]!.n).toBe(1)
    await pool.end()
  })

  it('a failing file applies NONE of its statements and fails the run naming the file', async () => {
    await writeFile(
      join(migrations, '0001_bad.sql'),
      'CREATE TABLE ok (x INT); SELECT * FROM missing;',
    )
    const pool = createMigratablePool({ path: dbPath })
    await expect(applyMigrations(pool, migrations)).rejects.toThrow(/0001_bad\.sql/)
    // The whole file rolled back — the table before the bad statement is gone.
    const tables = await pool.query<{ n: number }>(
      "SELECT count(*) AS n FROM information_schema.tables WHERE table_name = 'ok'",
    )
    expect(tables.rows[0]!.n).toBe(0)
    await pool.end()
  })

  it('names EVERY broken file in one error', async () => {
    await writeFile(join(migrations, '0001_bad.sql'), 'SELECT * FROM missing1;')
    await writeFile(join(migrations, '0002_also_bad.sql'), 'SELECT * FROM missing2;')
    const pool = createMigratablePool({ path: dbPath })
    const error = await applyMigrations(pool, migrations).catch((e: Error) => e.message)
    expect(error).toMatch(/0001_bad\.sql/)
    expect(error).toMatch(/0002_also_bad\.sql/)
    await pool.end()
  })

  it('an "already exists" error is a warning, not a failure', async () => {
    await writeFile(join(migrations, '0001_init.sql'), 'CREATE TABLE dup (x INT);')
    const pool = createMigratablePool({ path: dbPath })
    await applyMigrations(pool, migrations)
    // Hand-craft an unrecorded file that re-creates the same table.
    await writeFile(join(migrations, '0002_dup.sql'), 'CREATE TABLE dup (x INT);')
    await expect(applyMigrations(pool, migrations)).resolves.toBeUndefined()
    await pool.end()
  })

  it('rejects a missing table even when its SQL contains already exists', async () => {
    const p = createMigratablePool({ path: dbPath })
    try {
      await writeFile(join(migrations, 'missing.sql'), 'SELECT * FROM absent /* already exists */;')
      await expect(applyMigrations(p, migrations)).rejects.toThrow(/missing.sql/)
    } finally {
      await p.end()
    }
  })

  it('namespaces keep two directories with the same basename independent', async () => {
    const other = join(dir, 'other-migrations')
    await mkdir(other, { recursive: true })
    await writeFile(join(migrations, '0001_init.sql'), 'CREATE TABLE first (x INT);')
    await writeFile(join(other, '0001_init.sql'), 'CREATE TABLE second (x INT);')
    const pool = createMigratablePool({ path: dbPath })
    await applyMigrations(pool, migrations)
    await applyMigrations(pool, other, { namespace: 'other' })
    const rows = await pool.query<{ file: string }>(
      `SELECT file FROM "${MIGRATION_LEDGER}" ORDER BY file`,
    )
    expect(rows.rows.map((r) => r.file)).toEqual(['0001_init.sql', 'other/0001_init.sql'])
    await pool.end()
  })

  it('accepts a migration wrapped in an explicit BEGIN and COMMIT', async () => {
    await writeFile(
      join(migrations, '0001_selfmanaged.sql'),
      'BEGIN; CREATE TABLE self (x INT); COMMIT;',
    )
    const pool = createMigratablePool({ path: dbPath })
    await applyMigrations(pool, migrations)
    expect(
      (
        await pool.query<{ n: number }>(
          "SELECT count(*) AS n FROM information_schema.tables WHERE table_name = 'self'",
        )
      ).rows[0]!.n,
    ).toBe(1)
    await pool.end()
  })

  it('rolls back a wrapped migration when recording its ledger entry fails', async () => {
    const p = createMigratablePool({ path: dbPath })
    try {
      await p.query(
        `CREATE TABLE "${MIGRATION_LEDGER}" (file VARCHAR PRIMARY KEY, namespace VARCHAR CHECK (namespace <> 'bad'))`,
      )
      await writeFile(
        join(migrations, 'wrapped.sql'),
        '/* comment */ BEGIN; CREATE TABLE partial (v INT); COMMIT;',
      )
      await expect(applyMigrations(p, migrations, { namespace: 'bad' })).rejects.toThrow(
        /wrapped.sql/,
      )
      expect(
        (
          await p.query(
            "SELECT table_name FROM information_schema.tables WHERE table_name = 'partial'",
          )
        ).rows,
      ).toEqual([])
    } finally {
      await p.end()
    }
  })

  it('refuses an internal commit before running the first statement', async () => {
    const p = createMigratablePool({ path: dbPath })
    try {
      await writeFile(
        join(migrations, 'broken.sql'),
        'BEGIN; CREATE TABLE partial (v INT); COMMIT; SELECT missing;',
      )
      await expect(applyMigrations(p, migrations)).rejects.toThrow(/commit atomically/)
      expect(
        (
          await p.query(
            "SELECT table_name FROM information_schema.tables WHERE table_name = 'partial'",
          )
        ).rows,
      ).toEqual([])
    } finally {
      await p.end()
    }
  })

  it('an empty or missing directory is a no-op, not an error', async () => {
    const pool = createMigratablePool({ path: dbPath })
    await expect(applyMigrations(pool, join(dir, 'nope'))).resolves.toBeUndefined()
    await pool.end()
  })
})

describe('Postgres-dialect translation', () => {
  it('translates jsonb types and casts, and drops index USING <method>', async () => {
    await writeFile(
      join(migrations, '0001_pg.sql'),
      `CREATE TABLE pg (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), meta JSONB NOT NULL DEFAULT '{}'::jsonb, made_at TIMESTAMPTZ DEFAULT now());
       CREATE INDEX pg_meta_idx ON pg USING btree (meta);
       ALTER TABLE pg ADD COLUMN IF NOT EXISTS extra VARCHAR;
       ALTER TABLE pg DROP COLUMN IF EXISTS ghost;`,
    )
    const pool = createMigratablePool({ path: dbPath })
    await applyMigrations(pool, migrations)
    const type = await pool.query<{ data_type: string }>(
      "SELECT data_type FROM information_schema.columns WHERE table_name = 'pg' AND column_name = 'meta'",
    )
    expect(type.rows[0]!.data_type.toUpperCase()).toBe('JSON')
    await pool.end()
  })
})

describe('createMigrator', () => {
  it('runs against DUCKDB_PATH and closes its own pool', async () => {
    await writeFile(join(migrations, '0001_init.sql'), 'CREATE TABLE via_env (x INT);')
    const previous = process.env.DUCKDB_PATH
    process.env.DUCKDB_PATH = dbPath
    try {
      await createMigrator(migrations)()
      const pool = createMigratablePool({ path: dbPath })
      expect(
        (
          await pool.query<{ n: number }>(
            "SELECT count(*) AS n FROM information_schema.tables WHERE table_name = 'via_env'",
          )
        ).rows[0]!.n,
      ).toBe(1)
      await pool.end()
    } finally {
      if (previous === undefined) delete process.env.DUCKDB_PATH
      else process.env.DUCKDB_PATH = previous
    }
  })
})
