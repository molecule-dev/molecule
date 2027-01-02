import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'
import { hasProvider, setProvider } from '@molecule/api-search'
import { createProvider as createSqliteSearchProvider } from '@molecule/api-search-sqlite'

import {
  checkArticleResourceAccess,
  createArticle,
  deleteArticle,
  listArticles,
  updateArticle,
} from '../service.js'

describe('@molecule/api-resource-article bonded search & comment moderation', () => {
  let dir: string
  let pool: ReturnType<typeof createPool>
  let previousPath: string | undefined

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'article-search-mod-'))
    const migrations = join(dir, 'migrations')
    mkdirSync(migrations)
    const setup = new URL('../__setup__/', import.meta.url)
    const sqlFiles = readdirSync(setup)
      .filter((f) => f.endsWith('.sql'))
      .sort()
    sqlFiles.forEach((file, idx) => {
      copyFileSync(new URL(file, setup), join(migrations, `${idx + 1}-${file}`))
    })
    const dbPath = join(dir, 'test.db')
    previousPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = dbPath
    await createMigrator(migrations)()
    pool = createPool({ path: dbPath })
    setPool(pool)
    setStore(createStore(pool))
  })

  afterEach(async () => {
    await pool.end()
    if (previousPath === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = previousPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('falls back to database ilike search when search is unbonded or query has no search tokens', async () => {
    expect(hasProvider()).toBe(false)
    const pub = await createArticle('author-1', {
      title: 'Unbonded Search Guide',
      description: 'Database fallback coverage',
      body: 'Works without a search provider bond.',
      tagList: ['fallback'],
      status: 'published',
    })
    await createArticle('author-1', {
      title: 'Hidden Unbonded Draft',
      body: 'Draft matching Unbonded keyword.',
      status: 'draft',
    })

    // Unbonded search still matches published articles and hides drafts from anonymous viewers.
    const hits = await listArticles({ q: 'Unbonded' })
    expect(hits.total).toBe(1)
    expect(hits.data.map((a) => a.id)).toEqual([pub.id])

    // Author requesting status='all' sees both matches through the same fallback.
    const authorHits = await listArticles({ q: 'Unbonded', status: 'all', viewerId: 'author-1' })
    expect(authorHits.total).toBe(2)

    // No-token punctuation queries do not match everything via wildcard expansion.
    expect((await listArticles({ q: '---' })).total).toBe(0)
  })

  it('indexes articles into the bonded search provider on create, update, and delete', async () => {
    setProvider(createSqliteSearchProvider())
    expect(hasProvider()).toBe(true)
    const a1 = await createArticle('author-1', {
      title: 'SQLite Full-Text Search',
      description: 'Indexing notes',
      body: 'FTS5 makes prefix search fast.',
      tagList: ['sqlite', 'search'],
      status: 'published',
    })
    const a2 = await createArticle('author-1', {
      title: 'Draft About SQLite',
      body: 'Unpublished sqlite notes.',
      status: 'draft',
    })

    // Published search uses FTS5 and excludes drafts for anonymous viewers.
    const hits = await listArticles({ q: 'sqlite' })
    expect(hits.total).toBe(1)
    expect(hits.data.map((a) => a.id)).toEqual([a1.id])

    // Author viewing all sees both published and draft matches.
    const allHits = await listArticles({ q: 'sqlite', status: 'all', viewerId: 'author-1' })
    expect(allHits.total).toBe(2)
    expect(allHits.data.map((a) => a.id).sort()).toEqual([a1.id, a2.id].sort())

    // Updating the article refreshes the search index.
    const updated = await updateArticle(a1.slug, 'author-1', {
      title: 'Postgres Indexing Guide',
      body: 'GIN indexes for full-text search.',
      tagList: ['postgres'],
      preserveSlug: true,
    })
    expect(updated.status).toBe('ok')
    expect((await listArticles({ q: 'sqlite' })).total).toBe(0)
    expect((await listArticles({ q: 'postgres' })).data.map((a) => a.id)).toEqual([a1.id])

    // Symbol-only queries fall back safely without treating % as a match-all wildcard.
    expect((await listArticles({ q: '%' })).total).toBe(0)

    // Deleting removes the article from the search index.
    expect((await deleteArticle(a1.slug, 'author-1')).status).toBe('ok')
    expect((await listArticles({ q: 'postgres' })).total).toBe(0)
  })

  it('allows only the article author to moderate comments on their article', async () => {
    const article = await createArticle('author-1', {
      title: 'Moderated Post',
      body: 'Hello readers.',
      status: 'published',
    })

    expect(
      await checkArticleResourceAccess({
        resourceType: 'article',
        resourceId: article.id,
        action: 'moderate',
        viewerId: 'author-1',
      }),
    ).toBe(true)
    expect(
      await checkArticleResourceAccess({
        resourceType: 'article',
        resourceId: article.id,
        action: 'moderate',
        viewerId: 'stranger-2',
      }),
    ).toBe(false)
    expect(
      await checkArticleResourceAccess({
        resourceType: 'article',
        resourceId: article.id,
        action: 'moderate',
        viewerId: null,
      }),
    ).toBe(false)
  })

  it('applies rate limiting to article write routes and delegates scaffold-router.ts to createArticleRouter', () => {
    const factorySrc = readFileSync(new URL('../router.ts', import.meta.url), 'utf-8')
    expect(factorySrc).toContain("rateLimitResourceRoute('article:write'")
    expect(factorySrc).toMatch(/router\.post\('\/articles',\s*\.\.\.writeRateLimit,/)
    expect(factorySrc).toMatch(/router\.put\('\/articles\/:slug',\s*\.\.\.writeRateLimit,/)
    expect(factorySrc).toMatch(/router\.delete\('\/articles\/:slug',\s*\.\.\.writeRateLimit,/)
    expect(factorySrc).toContain("uniqueArticleSlug() reserves 'feed' and 'tags'")
    expect(factorySrc).toContain('createArticleSchema.omit({ metadata: true })')
    expect(factorySrc).toContain('updateArticleSchema.omit({ metadata: true })')
    expect(factorySrc).toContain('preserveSlug: updateData.preserveSlug ?? defaultPreserveSlug')

    const scaffoldSrc = readFileSync(new URL('../scaffold-router.ts', import.meta.url), 'utf-8')
    expect(scaffoldSrc).toContain("from '@molecule/api-resource-article/express'")
    expect(scaffoldSrc).toContain('createArticleRouter(')
    expect(scaffoldSrc).toContain('// optional: reactions')
    expect(Buffer.byteLength(scaffoldSrc, 'utf8')).toBeLessThan(750)
  })

  it("preserveSlug: 'published' keeps published permalinks stable while re-slugging drafts", async () => {
    const draft = await createArticle('author-1', {
      title: 'Untitled Draft',
      body: 'Working notes.',
      status: 'draft',
    })
    const renamedDraft = await updateArticle(draft.slug, 'author-1', {
      title: 'Final Draft Title',
      preserveSlug: 'published',
    })
    expect(renamedDraft.status).toBe('ok')
    if (renamedDraft.status !== 'ok') return
    expect(renamedDraft.article.slug).toBe('final-draft-title')

    const published = await updateArticle(renamedDraft.article.slug, 'author-1', {
      status: 'published',
      preserveSlug: 'published',
    })
    expect(published.status).toBe('ok')
    if (published.status !== 'ok') return
    const originalSlug = published.article.slug

    const editedPublished = await updateArticle(originalSlug, 'author-1', {
      title: 'Updated Published Headline',
      preserveSlug: 'published',
    })
    expect(editedPublished.status).toBe('ok')
    if (editedPublished.status !== 'ok') return
    expect(editedPublished.article.slug).toBe(originalSlug)
    expect(editedPublished.article.title).toBe('Updated Published Headline')
  })

  it('documents bonded search, unbonded/no-token fallback, and moderation role separation in src/index.ts', () => {
    const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf-8')
    expect(indexSrc.includes('\u2014')).toBe(false)
    const beforeRemarks = indexSrc.split('@remarks')[0] ?? ''
    expect(beforeRemarks).toMatch(/@molecule\/api-search/i)
    expect(beforeRemarks).toMatch(/ilike/i)
    expect(beforeRemarks).toMatch(/no-token|symbol/i)
    expect(beforeRemarks).toMatch(/bystander/i)
    expect(beforeRemarks).toMatch(/204/)
    expect(beforeRemarks).toMatch(/403/)
  })
})
