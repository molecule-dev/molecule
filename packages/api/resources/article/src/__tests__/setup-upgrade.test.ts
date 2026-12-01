/**
 * The upgrade half of the tag-order fix: a database that already applied
 * `articles.sql` never re-runs it — the migration ledger records a setup file
 * once — so the `position` column reaches an existing `article_tags` only
 * through `articles_position.sql`. This drives the real SQLite migrator over a
 * database in exactly that state.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createMigrator } from '@molecule/api-database-sqlite'

const setup = new URL('../__setup__/', import.meta.url).pathname

let dir: string
let dbPath: string
let prevPath: string | undefined

/** The columns of `article_tags`, read from the database file. */
const columns = (): string[] => {
  const db = new Database(dbPath)
  try {
    return (
      db.prepare("SELECT name FROM pragma_table_info('article_tags')").all() as { name: string }[]
    ).map((c) => c.name)
  } finally {
    db.close()
  }
}

/** The setup files the ledger records as applied. */
const ledger = (): string[] => {
  const db = new Database(dbPath)
  try {
    return (
      db.prepare('SELECT file FROM "_molecule_migrations" ORDER BY file').all() as {
        file: string
      }[]
    ).map((r) => r.file)
  } finally {
    db.close()
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'article-setup-upgrade-'))
  const setupDir = join(dir, '__setup__')
  mkdirSync(setupDir)
  // Simulate a pre-status/pre-position articles.sql fixture without those columns.
  const preUpgradeSql = readFileSync(join(setup, 'articles.sql'), 'utf8')
    .replace(/^\s*"status"[^\n]*\n/m, '')
    .replace(/^\s*"publishedAt"[^\n]*\n/m, '')
    .replace(/^\s*"metadata"[^\n]*\n/m, '')
    .replace(/^\s*"position"[^\n]*\n/m, '')
    .replace(/^CREATE INDEX IF NOT EXISTS "idx_articles_status_published"[^\n]*\n/m, '')
  writeFileSync(join(setupDir, 'articles.sql'), preUpgradeSql)
  dbPath = join(dir, 'app.db')
  prevPath = process.env.SQLITE_PATH
  process.env.SQLITE_PATH = dbPath
  await createMigrator(setupDir)()
})

afterAll(() => {
  if (prevPath === undefined) delete process.env.SQLITE_PATH
  else process.env.SQLITE_PATH = prevPath
  rmSync(dir, { recursive: true, force: true })
})

describe('article_tags position upgrade', () => {
  it('adds position to a table that predates it, and records the new setup file', async () => {
    expect(columns()).not.toContain('position')
    expect(ledger()).toEqual(['articles.sql'])

    // The scaffold ships the package's setup files together; articles.sql is
    // already recorded, so the new file is what runs.
    copyFileSync(
      join(setup, 'articles_position.sql'),
      join(dir, '__setup__', 'articles_position.sql'),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await createMigrator(join(dir, '__setup__'))()

    expect(columns()).toContain('position')
    expect(ledger()).toEqual(['articles.sql', 'articles_position.sql'])
    // Nothing warned: the file applies whole and is recorded, so the next boot
    // runs nothing of it.
    expect(warn).not.toHaveBeenCalled()
  })

  it('leaves the upgraded table usable: a row keeps its order', () => {
    const db = new Database(dbPath)
    try {
      db.exec(
        `INSERT INTO "articles" ("id", "slug", "title", "body", "authorId")
         VALUES ('a', 'a', 'A', 'x', 'u')`,
      )
      db.exec(`INSERT INTO "article_tags" ("articleId", "tag", "position") VALUES ('a', 'z', 0)`)
      db.exec(`INSERT INTO "article_tags" ("articleId", "tag", "position") VALUES ('a', 'm', 1)`)
      expect(() =>
        db.exec(
          `INSERT INTO "article_tags" ("articleId", "tag", "position") VALUES ('a', 'bad', -1)`,
        ),
      ).toThrow(/CHECK constraint failed/)
      const rows = db
        .prepare(
          `SELECT "tag" FROM "article_tags" WHERE "articleId" = 'a' ORDER BY "position" ASC, "tag" ASC`,
        )
        .all() as { tag: string }[]
      expect(rows.map((r) => r.tag)).toEqual(['z', 'm'])
    } finally {
      db.close()
    }
  })

  it('adds status and publishedAt to a pre-status articles table without warnings', async () => {
    copyFileSync(join(setup, 'articles_status.sql'), join(dir, '__setup__', 'articles_status.sql'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await createMigrator(join(dir, '__setup__'))()

    const db = new Database(dbPath)
    try {
      const cols = (
        db.prepare("SELECT name FROM pragma_table_info('articles')").all() as { name: string }[]
      ).map((c) => c.name)
      expect(cols).toContain('status')
      expect(cols).toContain('publishedAt')
      const legacy = db.prepare(`SELECT "status" FROM "articles" WHERE "id" = 'a'`).get() as {
        status: string
      }
      expect(legacy.status).toBe('published')
      expect(() => db.exec(`UPDATE "articles" SET "status" = 'invalid' WHERE "id" = 'a'`)).toThrow(
        /CHECK constraint failed/,
      )
    } finally {
      db.close()
    }
    expect(ledger()).toEqual(['articles.sql', 'articles_position.sql', 'articles_status.sql'])
    expect(warn).not.toHaveBeenCalled()
  })
})
