import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock mysql2/promise (the existing provider tests mock it the same way). Real
// file I/O is kept — the migrator reads .sql files in order and runs each via a
// multi-statement connection; the driver itself is mocked.
const { createConnectionMock, adminQuery, adminEnd, migrationQuery, migrationEnd } = vi.hoisted(
  () => {
    const adminQuery = vi.fn().mockResolvedValue([[], []])
    const adminEnd = vi.fn().mockResolvedValue(undefined)
    const migrationQuery = vi.fn().mockResolvedValue([[], []])
    const migrationEnd = vi.fn().mockResolvedValue(undefined)
    // Stateless (no call counter to reset between tests): the migration
    // connection is the one opened with multipleStatements; the admin/createdb
    // connection is not.
    const createConnectionMock = vi.fn(async (cfg?: { multipleStatements?: boolean }) =>
      cfg?.multipleStatements
        ? {
            // The ledger's own queries are kept out of migrationQuery, so it sees only
            // migration files and session setup.
            query: (sql: string, params?: unknown[]) =>
              /_molecule_migrations|information_schema\.tables/.test(sql)
                ? Promise.resolve([[]])
                : params === undefined
                  ? migrationQuery(sql)
                  : migrationQuery(sql, params),
            end: migrationEnd,
          }
        : { query: adminQuery, end: adminEnd },
    )
    return { createConnectionMock, adminQuery, adminEnd, migrationQuery, migrationEnd }
  },
)

vi.mock('mysql2/promise', () => ({
  default: { createConnection: createConnectionMock },
  createConnection: createConnectionMock,
}))

vi.mock(import('@molecule/api-analytics'), async (importOriginal) => ({
  ...(await importOriginal()),
  trackBondFailure: vi.fn(),
}))
import { trackBondFailure } from '@molecule/api-analytics'

import { createMigrator } from '../migrator.js'

describe('createMigrator (mysql)', () => {
  let workDir: string
  let migrationsDir: string
  let savedEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    vi.clearAllMocks()
    workDir = mkdtempSync(join(tmpdir(), 'mol-mysql-migrator-'))
    migrationsDir = join(workDir, 'migrations')
    mkdirSync(migrationsDir, { recursive: true })
    savedEnv = process.env
    process.env = { ...savedEnv, MYSQL_DATABASE: 'recipes', MYSQL_HOST: 'db', MYSQL_USER: 'app' }
    delete process.env.MYSQL_URL
  })

  afterEach(() => {
    process.env = savedEnv
    rmSync(workDir, { recursive: true, force: true })
  })

  it('creates the database then runs migrations on a multi-statement connection', async () => {
    writeFileSync(
      join(migrationsDir, '0001_init.sql'),
      'CREATE TABLE categories (id VARCHAR(36) PRIMARY KEY);\n' +
        'CREATE TABLE recipes (id VARCHAR(36) PRIMARY KEY, category VARCHAR(36));',
    )

    await createMigrator(migrationsDir)()

    // Admin connection (no database) issues CREATE DATABASE IF NOT EXISTS.
    expect(adminQuery).toHaveBeenCalledWith('CREATE DATABASE IF NOT EXISTS ??', ['recipes'])
    expect(adminEnd).toHaveBeenCalled()
    // Migration connection selects the db and enables multi-statement.
    expect(createConnectionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ database: 'recipes', multipleStatements: true }),
    )
    // The migrator issues two SET statements (ANSI_QUOTES + FK checks) before the
    // migration files; assert on the file queries (non-SET) only.
    const fileCalls = migrationQuery.mock.calls.filter((c) => !/^SET /i.test(String(c[0])))
    expect(fileCalls).toHaveLength(1)
    expect(migrationQuery).toHaveBeenCalledWith(expect.stringContaining('ANSI_QUOTES'))
    expect(migrationEnd).toHaveBeenCalled()
  })

  it('derives host/user/db from MYSQL_URL when set', async () => {
    process.env.MYSQL_URL = 'mysql://root:secret@dbhost:3307/shop'
    writeFileSync(join(migrationsDir, '0001.sql'), 'CREATE TABLE t (id INT);')

    await createMigrator(migrationsDir)()

    expect(adminQuery).toHaveBeenCalledWith('CREATE DATABASE IF NOT EXISTS ??', ['shop'])
    expect(createConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'dbhost', port: 3307, user: 'root', database: 'shop' }),
    )
  })

  it('closes the admin client and reports a handled provisioning failure', async () => {
    adminQuery.mockRejectedValueOnce(
      Object.assign(new Error('private value'), { code: 'ER_DBACCESS_DENIED_ERROR' }),
    )
    await createMigrator(migrationsDir)()
    expect(adminEnd).toHaveBeenCalledTimes(1)
    expect(migrationEnd).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-mysql',
      operation: 'migrate',
      error: expect.objectContaining({ name: 'ER_DBACCESS_DENIED_ERROR', message: '' }),
    })
  })

  it('preserves the migration error when closing the connection also fails', async () => {
    const failure = new Error('failed to configure session')
    migrationQuery.mockRejectedValueOnce(failure)
    migrationEnd.mockRejectedValueOnce(new Error('socket closed'))
    await expect(createMigrator(migrationsDir)()).rejects.toBe(failure)
    expect(trackBondFailure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'end' }))
  })

  it('applies migration files in lexical order', async () => {
    writeFileSync(join(migrationsDir, '0002_b.sql'), 'CREATE TABLE b (id INT);')
    writeFileSync(join(migrationsDir, '0001_a.sql'), 'CREATE TABLE a (id INT);')

    await createMigrator(migrationsDir)()

    const fileCalls = migrationQuery.mock.calls.filter((c) => !/^SET /i.test(String(c[0])))
    expect(fileCalls).toHaveLength(2)
    expect(fileCalls[0][0]).toContain('CREATE TABLE a')
    expect(fileCalls[1][0]).toContain('CREATE TABLE b')
  })

  it('keeps ALTER-looking string data in its original statement', async () => {
    const sql =
      "INSERT INTO labels VALUES ('ALTER TABLE ghost ADD COLUMN IF NOT EXISTS id INTEGER; ::text');"
    writeFileSync(join(migrationsDir, 'labels.sql'), sql)
    await createMigrator(migrationsDir)()
    expect(migrationQuery).toHaveBeenCalledWith(sql)
  })

  it('rejects a driver failure even when its message quotes the words already exists', async () => {
    writeFileSync(join(migrationsDir, 'broken.sql'), 'SELECT 1;')
    migrationQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(
        Object.assign(new Error("Unknown column 'already exists'"), { code: 'ER_BAD_FIELD_ERROR' }),
      )
    await expect(createMigrator(migrationsDir)()).rejects.toThrow(/broken\.sql/)
  })

  it('is a no-op (no migration query, no throw) when there are no .sql files', async () => {
    await expect(createMigrator(migrationsDir)()).resolves.toBeUndefined()
    // No migration FILE queries (the two SET statements may still run).
    expect(migrationQuery.mock.calls.filter((c) => !/^SET /i.test(String(c[0])))).toHaveLength(0)
    expect(migrationEnd).toHaveBeenCalled()
  })

  it('continues past an idempotent "already exists" error (IF NOT EXISTS re-runs must not abort)', async () => {
    writeFileSync(join(migrationsDir, '0001_ok.sql'), 'CREATE TABLE ok (id VARCHAR(36));')
    writeFileSync(join(migrationsDir, '0002_dup.sql'), 'CREATE TABLE dup (id VARCHAR(36));')
    writeFileSync(join(migrationsDir, '0003_ok.sql'), 'CREATE TABLE ok2 (id VARCHAR(36));')
    migrationQuery.mockImplementation((sql: string) => {
      if (/^SET /i.test(sql)) return Promise.resolve()
      if (sql.includes('dup')) {
        const err = Object.assign(new Error("Table 'dup' already exists"), {
          code: 'ER_TABLE_EXISTS_ERROR',
        })
        return Promise.reject(err)
      }
      return Promise.resolve()
    })

    await expect(createMigrator(migrationsDir)()).resolves.toBeUndefined()
    const fileCalls = migrationQuery.mock.calls.filter((c) => !/^SET /i.test(String(c[0])))
    expect(fileCalls).toHaveLength(3) // ran all three despite the middle "duplicate"
  })

  it('REGRESSION: a genuinely broken migration fails the run with an actionable summary instead of silently continuing', async () => {
    writeFileSync(join(migrationsDir, '0001_ok.sql'), 'CREATE TABLE ok (id VARCHAR(36));')
    writeFileSync(join(migrationsDir, '0002_broken.sql'), 'CREAT TABLE typo (id VARCHAR(36));')
    writeFileSync(join(migrationsDir, '0003_ok.sql'), 'CREATE TABLE ok2 (id VARCHAR(36));')
    migrationQuery.mockImplementation((sql: string) => {
      if (/^SET /i.test(sql)) return Promise.resolve()
      if (sql.includes('typo')) {
        return Promise.reject(new Error('You have an error in your SQL syntax'))
      }
      return Promise.resolve()
    })

    // Before the fix, EVERY per-file error (idempotent or not) was only
    // warn-logged — the app would boot with a missing/partial schema.
    await expect(createMigrator(migrationsDir)()).rejects.toThrow(/0002_broken\.sql/)
    const fileCalls = migrationQuery.mock.calls.filter((c) => !/^SET /i.test(String(c[0])))
    expect(fileCalls).toHaveLength(3) // still attempts every file
    expect(migrationEnd).toHaveBeenCalled() // connection closed even on failure
  })

  it('honors ADD COLUMN IF NOT EXISTS: applied on its own, a duplicate column is not a failure', async () => {
    // MySQL 8 has no such clause. Inside the file it was either a syntax error or —
    // rewritten to a bare ADD COLUMN — it aborted the multi-statement query at the
    // duplicate column, skipping the statements after it and leaving the file
    // unrecorded, warned about on every boot.
    writeFileSync(
      join(migrationsDir, '0001_tags.sql'),
      'CREATE TABLE IF NOT EXISTS "article_tags" ("id" VARCHAR(36) PRIMARY KEY, "position" INTEGER);\n' +
        'CREATE INDEX IF NOT EXISTS "idx_article_tags_tag" ON "article_tags" ("tag");\n' +
        'ALTER TABLE "article_tags" ADD COLUMN IF NOT EXISTS "position" INTEGER NOT NULL DEFAULT 0;\n',
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    migrationQuery.mockImplementation((sql: string) => {
      if (/^SET /i.test(sql)) return Promise.resolve()
      // The column is already there — the clause's own case.
      if (/ADD COLUMN/i.test(sql)) {
        return Promise.reject(
          Object.assign(new Error("Duplicate column name 'position'"), {
            code: 'ER_DUP_FIELDNAME',
          }),
        )
      }
      return Promise.resolve()
    })

    await expect(createMigrator(migrationsDir)()).resolves.toBeUndefined()
    const fileCalls = migrationQuery.mock.calls.filter((c) => !/^SET /i.test(String(c[0])))
    // The file body in one query (index included — nothing is skipped), then the
    // ADD COLUMN on its own.
    expect(fileCalls).toHaveLength(2)
    expect(String(fileCalls[0][0])).toContain('CREATE INDEX "idx_article_tags_tag"')
    expect(String(fileCalls[0][0])).not.toContain('ADD COLUMN')
    expect(String(fileCalls[1][0])).toBe(
      'ALTER TABLE "article_tags" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0;',
    )
    expect(warn).not.toHaveBeenCalled()
  })

  it('still fails the run when an ADD COLUMN IF NOT EXISTS statement is genuinely broken', async () => {
    writeFileSync(
      join(migrationsDir, '0001_bad.sql'),
      'ALTER TABLE "missing" ADD COLUMN IF NOT EXISTS "position" INTEGER;\n',
    )
    migrationQuery.mockImplementation((sql: string) => {
      if (/^SET /i.test(sql)) return Promise.resolve()
      if (/ADD COLUMN/i.test(sql)) {
        return Promise.reject(new Error("Table 'missing' doesn't exist"))
      }
      return Promise.resolve()
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await expect(createMigrator(migrationsDir)()).rejects.toThrow(/0001_bad\.sql/)
  })

  it('prefixes ledger keys with namespace so setup and app migrations do not collide', async () => {
    writeFileSync(join(migrationsDir, '0001_init.sql'), 'CREATE TABLE "users" ("id" TEXT);\n')
    const recorded: unknown[][] = []
    createConnectionMock.mockImplementation(async (cfg?: { multipleStatements?: boolean }) =>
      cfg?.multipleStatements
        ? {
            query: (sql: string, params?: unknown[]) => {
              if (/SELECT "file" FROM "_molecule_migrations"/i.test(sql)) {
                return Promise.resolve([[{ file: '0001_init.sql' }]])
              }
              if (/INSERT IGNORE INTO "_molecule_migrations"/i.test(sql) && params) {
                recorded.push(params)
                return Promise.resolve([[]])
              }
              if (/information_schema\.tables/i.test(sql)) {
                return Promise.resolve([[{ n: 1 }]])
              }
              return Promise.resolve([[]])
            },
            end: migrationEnd,
          }
        : { query: adminQuery, end: adminEnd },
    )
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await createMigrator(migrationsDir, { namespace: '__setup__' })()
    expect(recorded.some((p) => p[0] === '__setup__/0001_init.sql')).toBe(true)
  })
})
