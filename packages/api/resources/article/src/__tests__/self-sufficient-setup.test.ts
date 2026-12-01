/**
 * This package works standalone with ONLY its own tables (`articles`, `article_tags`),
 * and cleanly activates favorites and followed-author feeds when `@molecule/api-resource-reaction`
 * and `@molecule/api-resource-follow` are also installed.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { create as dbCreate, findMany, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import {
  createArticle,
  deleteArticle,
  getArticleBySlug,
  getFeed,
  listArticles,
  setFavorite,
} from '../service.js'

const ALICE = '00000000-0000-4000-8000-00000000001a'
const BOB = '00000000-0000-4000-8000-00000000001b'

const here = new URL('.', import.meta.url).pathname
const setupDir = join(here, '..', '__setup__')
const setupFiles = readdirSync(setupDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()

let dir: string

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'article-self-sufficient-'))
  const migrations = join(dir, 'migrations')
  mkdirSync(migrations)
  setupFiles.forEach((file, index) => {
    copyFileSync(join(setupDir, file), join(migrations, `${index}-${file}`))
  })
  const path = join(dir, 'app.db')
  process.env.SQLITE_PATH = path
  await createMigrator(migrations)()
  setStore(createStore(createPool({ path })))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('a database built from this package’s own setup only', () => {
  it('ships only its own tables (no unused follows or reactions tables)', () => {
    expect(setupFiles).toEqual(['articles.sql', 'articles_position.sql', 'articles_status.sql'])
  })

  it('indexes each author’s articles by descending update time', async () => {
    const pool = createPool({ path: join(dir, 'app.db') })
    try {
      const { rows } = await pool.query(
        `SELECT name, "desc" FROM pragma_index_xinfo('idx_articles_author')
         WHERE "key" = 1 ORDER BY seqno`,
      )
      expect(rows).toEqual([
        { name: 'authorId', desc: 0 },
        { name: 'updatedAt', desc: 1 },
      ])
    } finally {
      await pool.end()
    }
  })

  it('creates, reads, lists, and deletes articles cleanly without follows/reactions tables', async () => {
    const article = await createArticle(ALICE, {
      title: 'Self sufficient',
      body: '  built from one package  ',
      tagList: ['setup'],
    })
    expect(article.slug).toBe('self-sufficient')
    expect(article.body).toBe('built from one package')
    expect(article.favoritesCount).toBe(0)
    expect(article.favorited).toBe(false)

    const read = await getArticleBySlug(article.slug)
    expect(read?.title).toBe('Self sufficient')
    expect(read?.tagList).toEqual(['setup'])

    const page = await listArticles({ viewerId: BOB })
    expect(page.total).toBe(1)

    // Without follows/reactions tables, optional queries return empty pages instead of throwing.
    expect((await getFeed(BOB)).data).toEqual([])
    expect((await listArticles({ favoritedBy: BOB })).data).toEqual([])

    // Rejects whitespace-only bodies.
    await expect(createArticle(ALICE, { title: 'Blank', body: '   ' })).rejects.toThrow()

    // Deleting an article succeeds without a reactions or comments table.
    const removed = await deleteArticle(article.slug, ALICE)
    expect(removed).toEqual({ status: 'ok', article: true })
  })

  it('activates favorites and cascades comment cleanup when those tables exist', async () => {
    const extraDir = mkdtempSync(join(tmpdir(), 'article-with-extras-'))
    try {
      const migrations = join(extraDir, 'migrations')
      mkdirSync(migrations)
      const files = [
        join(setupDir, 'articles.sql'),
        join(here, '../../../reaction/src/__setup__/reactions.sql'),
        join(here, '../../../comment/src/__setup__/comments.sql'),
      ]
      files.forEach((src, index) => copyFileSync(src, join(migrations, `${index}.sql`)))
      const path = join(extraDir, 'app.db')
      const prevPath = process.env.SQLITE_PATH
      process.env.SQLITE_PATH = path
      try {
        await createMigrator(migrations)()
      } finally {
        if (prevPath === undefined) delete process.env.SQLITE_PATH
        else process.env.SQLITE_PATH = prevPath
      }
      setStore(createStore(createPool({ path })))

      const article = await createArticle(ALICE, {
        title: 'Cascade target',
        body: 'Body text',
        tagList: ['cleanup'],
      })
      const favorited = await setFavorite(article.slug, BOB, true)
      expect(favorited?.favoritesCount).toBe(1)

      await dbCreate('comments', {
        resourceType: 'article',
        resourceId: article.id,
        userId: BOB,
        body: 'Nice post',
      })
      expect(
        await findMany('comments', {
          where: [{ field: 'resourceId', operator: '=', value: article.id }],
        }),
      ).toHaveLength(1)

      await deleteArticle(article.slug, ALICE)
      expect(
        await findMany('comments', {
          where: [{ field: 'resourceId', operator: '=', value: article.id }],
        }),
      ).toHaveLength(0)
    } finally {
      rmSync(extraDir, { recursive: true, force: true })
    }
  })
})
