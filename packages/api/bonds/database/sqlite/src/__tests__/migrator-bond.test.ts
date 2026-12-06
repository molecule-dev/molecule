import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { hasMigrator, runMigrations, setMigrator } from '@molecule/api-database'

import { createPool, migrator } from '../index.js'

describe('@molecule/api-database-sqlite migrator bond', () => {
  let dir: string | null = null
  let previousPath: string | undefined

  afterEach(() => {
    unbond('database-migrator')
    if (previousPath === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = previousPath
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = null
    }
  })

  it('bonds migrator through @molecule/api-database and applies SQL migrations', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sqlite-migrator-bond-'))
    const migrationsDir = join(dir, 'migrations')
    mkdirSync(migrationsDir)
    writeFileSync(
      join(migrationsDir, '001_items.sql'),
      'CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, name TEXT NOT NULL);',
    )
    const dbPath = join(dir, 'app.db')
    previousPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = dbPath

    setMigrator(migrator)
    expect(hasMigrator()).toBe(true)

    await runMigrations(migrationsDir, { legacyDirectories: [join(dir, '__setup__')] })

    const pool = createPool({ path: dbPath })
    try {
      const result = await pool.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'items'",
      )
      expect(result.rows).toEqual([{ name: 'items' }])
    } finally {
      await pool.end()
    }
  })
})
