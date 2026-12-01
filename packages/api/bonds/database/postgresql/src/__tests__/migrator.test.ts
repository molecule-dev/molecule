import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock pg (the same pattern index.test.ts uses). Real file I/O is kept — the
// migrator reads .sql files in order and feeds each whole file to
// client.query(); the driver itself is mocked.
const {
  mockClientClass,
  adminQuery,
  adminConnect,
  adminEnd,
  migrateQuery,
  migrateConnect,
  migrateEnd,
} = vi.hoisted(() => {
  const adminQuery = vi.fn().mockResolvedValue({ rows: [] })
  const adminConnect = vi.fn().mockResolvedValue(undefined)
  const adminEnd = vi.fn().mockResolvedValue(undefined)
  const migrateQuery = vi.fn().mockResolvedValue({ rows: [] })
  const migrateConnect = vi.fn().mockResolvedValue(undefined)
  const migrateEnd = vi.fn().mockResolvedValue(undefined)

  // Two connection strings are opened per run: the admin client (against
  // the 'postgres' maintenance db) and the migration client (against the
  // target db). Distinguish by the connectionString's pathname.
  const mockClientClass = vi.fn(function (opts?: { connectionString?: string }) {
    const isAdmin = opts?.connectionString?.endsWith('/postgres')
    return isAdmin
      ? { query: adminQuery, connect: adminConnect, end: adminEnd }
      : {
          // The ledger's own queries are kept out of migrateQuery, so it sees only
          // migration files (the ledger runs against a real engine in the pglite bond's tests).
          query: (sql: string, params?: unknown[]) =>
            /_molecule_migrations|information_schema\.tables|to_regclass/.test(sql)
              ? Promise.resolve({ rows: [] })
              : params === undefined
                ? migrateQuery(sql)
                : migrateQuery(sql, params),
          connect: migrateConnect,
          end: migrateEnd,
        }
  })

  return {
    mockClientClass,
    adminQuery,
    adminConnect,
    adminEnd,
    migrateQuery,
    migrateConnect,
    migrateEnd,
  }
})

vi.mock('pg', () => ({
  default: { Client: mockClientClass },
  Client: mockClientClass,
}))

vi.mock(import('@molecule/api-analytics'), async (importOriginal) => ({
  ...(await importOriginal()),
  trackBondFailure: vi.fn(),
}))
import { trackBondFailure } from '@molecule/api-analytics'

import { createMigrator } from '../migrator.js'

describe('createMigrator (postgresql)', () => {
  let workDir: string
  let migrationsDir: string
  let savedEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    vi.clearAllMocks()
    adminQuery.mockResolvedValue({ rows: [] })
    migrateQuery.mockResolvedValue({ rows: [] })
    workDir = mkdtempSync(join(tmpdir(), 'mol-pg-migrator-'))
    migrationsDir = join(workDir, 'migrations')
    mkdirSync(migrationsDir, { recursive: true })
    savedEnv = process.env
    process.env = { ...savedEnv, DATABASE_URL: 'postgres://localhost:5432/testdb' }
  })

  afterEach(() => {
    process.env = savedEnv
    rmSync(workDir, { recursive: true, force: true })
  })

  it('closes the admin client and reports a handled provisioning failure', async () => {
    adminQuery.mockRejectedValueOnce(Object.assign(new Error('private value'), { code: '42501' }))
    await createMigrator(migrationsDir)()
    expect(adminEnd).toHaveBeenCalledTimes(1)
    expect(migrateEnd).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-postgresql',
      operation: 'migrate',
      error: expect.objectContaining({ name: '42501', message: '' }),
    })
  })

  it('closes a failed connection and retains its original error if shutdown also fails', async () => {
    const failure = new Error('connect failed')
    migrateConnect.mockRejectedValueOnce(failure)
    migrateEnd.mockRejectedValueOnce(new Error('socket closed'))
    await expect(createMigrator(migrationsDir)()).rejects.toBe(failure)
    expect(trackBondFailure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'end' }))
  })

  it('applies migration files in lexical order', async () => {
    writeFileSync(join(migrationsDir, '0002_b.sql'), 'CREATE TABLE b (id TEXT);')
    writeFileSync(join(migrationsDir, '0001_a.sql'), 'CREATE TABLE a (id TEXT);')

    await createMigrator(migrationsDir)()

    expect(migrateQuery).toHaveBeenCalledTimes(2)
    expect(migrateQuery.mock.calls[0][0]).toContain('CREATE TABLE a')
    expect(migrateQuery.mock.calls[1][0]).toContain('CREATE TABLE b')
    expect(migrateEnd).toHaveBeenCalled()
  })

  it('retains the SQLSTATE when a genuinely broken statement mentions an existing object', async () => {
    const error = Object.assign(new Error('column "already exists" does not exist'), {
      code: '42703',
    })
    writeFileSync(join(migrationsDir, 'broken.sql'), 'SELECT "already exists"')
    migrateQuery.mockRejectedValueOnce(error)
    await expect(createMigrator(migrationsDir)()).rejects.toMatchObject({ errors: [error] })
  })

  it('continues past an idempotent "already exists" error (IF NOT EXISTS re-runs must not abort)', async () => {
    writeFileSync(join(migrationsDir, '0001_ok.sql'), 'CREATE TABLE ok (id TEXT);')
    writeFileSync(join(migrationsDir, '0002_dup.sql'), 'CREATE TABLE dup (id TEXT);')
    writeFileSync(join(migrationsDir, '0003_ok.sql'), 'CREATE TABLE ok2 (id TEXT);')
    migrateQuery.mockImplementation((sql: string) => {
      if (sql.includes('dup')) {
        const err = Object.assign(new Error('relation "dup" already exists'), { code: '42P07' })
        return Promise.reject(err)
      }
      return Promise.resolve({ rows: [] })
    })

    await expect(createMigrator(migrationsDir)()).resolves.toBeUndefined()
    expect(migrateQuery).toHaveBeenCalledTimes(3) // ran all three despite the middle "duplicate"
    expect(migrateEnd).toHaveBeenCalled()
  })

  it('REGRESSION: re-adding a PRIMARY KEY is idempotent, so an app can boot twice against a persistent database', async () => {
    // `CREATE TABLE IF NOT EXISTS` + a separate `ALTER TABLE ... ADD CONSTRAINT
    // ... PRIMARY KEY` is the shape pg_dump emits and what every fleet template
    // (and every user pasting a dump) ships. On the SECOND boot the CREATE is
    // skipped and the ADD CONSTRAINT re-runs — pg answers 42P16 "multiple
    // primary keys", NOT 42710/"already exists", because it checks for an
    // existing PK before it checks the constraint name. That is an idempotency
    // signal (the table already has its PK), but it used to be classified as a
    // broken migration, so the API refused to boot and inventory-management lost
    // 92 of 113 e2e tests to a dead server.
    writeFileSync(join(migrationsDir, '0001_ok.sql'), 'CREATE TABLE ok (id TEXT);')
    writeFileSync(
      join(migrationsDir, '0002_pk.sql'),
      'CREATE TABLE IF NOT EXISTS orders (id uuid NOT NULL);\n' +
        'ALTER TABLE ONLY orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id);',
    )
    writeFileSync(join(migrationsDir, '0003_ok.sql'), 'CREATE TABLE ok2 (id TEXT);')
    migrateQuery.mockImplementation((sql: string) => {
      if (sql.includes('orders_pkey')) {
        const err = Object.assign(
          new Error('multiple primary keys for table "orders" are not allowed'),
          { code: '42P16' },
        )
        return Promise.reject(err)
      }
      return Promise.resolve({ rows: [] })
    })

    await expect(createMigrator(migrationsDir)()).resolves.toBeUndefined()
    expect(migrateQuery).toHaveBeenCalledTimes(3)
    expect(migrateEnd).toHaveBeenCalled()
  })

  it('REGRESSION: a genuinely broken migration (syntax error) fails the run with an actionable summary instead of silently continuing', async () => {
    writeFileSync(join(migrationsDir, '0001_ok.sql'), 'CREATE TABLE ok (id TEXT);')
    writeFileSync(join(migrationsDir, '0002_broken.sql'), 'CREAT TABLE typo (id TEXT);')
    writeFileSync(join(migrationsDir, '0003_ok.sql'), 'CREATE TABLE ok2 (id TEXT);')
    migrateQuery.mockImplementation((sql: string) => {
      if (sql.includes('typo')) {
        // A real syntax error has no idempotency-whitelisted code.
        return Promise.reject(new Error('syntax error at or near "CREAT"'))
      }
      return Promise.resolve({ rows: [] })
    })

    // Before the fix, EVERY per-file error (idempotent or not) was caught and
    // only warn-logged — the app would boot with a missing/partial schema and
    // the real cause (a typo'd migration) would never surface at boot time.
    await expect(createMigrator(migrationsDir)()).rejects.toThrow(/0002_broken\.sql/)
    await expect(createMigrator(migrationsDir)()).rejects.toThrow(/syntax error/)
    // Still attempts every file (0001 and 0003 succeed) rather than aborting
    // at the first failure — the boot log reports every broken file at once.
    expect(migrateQuery).toHaveBeenCalledTimes(6) // 3 files × 2 runs above
    expect(migrateEnd).toHaveBeenCalled() // connection is always closed, even on failure
  })

  it('never prints the database password when it cannot connect', async () => {
    writeFileSync(join(migrationsDir, '0001_ok.sql'), 'CREATE TABLE ok (id TEXT);')
    // Assembled at runtime so no credential-shaped literal sits in the source.
    const password = ['hunt', 'er2'].join('')
    process.env.DATABASE_URL = `postgres://app:${password}@db.internal:5432/testdb`
    migrateConnect.mockRejectedValueOnce(new Error('connection refused'))
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '))
    })
    try {
      await expect(createMigrator(migrationsDir)()).rejects.toThrow(/connection refused/)
    } finally {
      spy.mockRestore()
    }
    const out = errors.join('\n')
    expect(out).not.toContain(password)
    expect(out).not.toContain('app:')
    expect(out).toContain('db.internal:5432/testdb') // enough to find the setting
  })

  it('is a no-op (no query, no throw) when the migrations directory has no .sql files', async () => {
    await expect(createMigrator(migrationsDir)()).resolves.toBeUndefined()
    expect(migrateQuery).not.toHaveBeenCalled()
    expect(migrateEnd).toHaveBeenCalled()
  })

  it('does not abort the run when the database auto-create step fails', async () => {
    adminConnect.mockRejectedValueOnce(new Error('connection refused'))
    writeFileSync(join(migrationsDir, '0001.sql'), 'CREATE TABLE t (id TEXT);')

    await expect(createMigrator(migrationsDir)()).resolves.toBeUndefined()
    expect(migrateQuery).toHaveBeenCalledTimes(1)
  })
})
