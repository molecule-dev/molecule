/**
 * Verifies the consolidated first-read contract of `@molecule/api-resource-article`:
 * - Exact real exports on `@molecule/api-resource-article` and `@molecule/api-resource-article/express`
 *   with no fake compatibility aliases for invented symbol names.
 * - First-read import & behavior table and named `## Validation Limits` section in `src/index.ts`
 *   (compact enough to stay under the 4,000-character README intro budget, zero em-dashes).
 * - Clean TypeScript compilation of first-read router and service usage against the package source.
 * - Live HTTP router and direct-service behavior for list envelopes vs bare `TagCount[]`,
 *   published defaults, draft privacy, author-only edits/deletes, `preserveSlug` defaults,
 *   and `ARTICLE_LIMITS`.
 *
 * @module
 */

import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import express from 'express'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import * as rootExports from '../index.js'
import {
  allTags,
  ARTICLE_LIMITS,
  ArticleFeatureUnavailableError,
  createArticle,
  createArticleSchema,
  deleteArticle,
  getArticleBySlug,
  listArticles,
  registerArticleResourceAccess,
  updateArticle,
} from '../index.js'
import * as expressExports from '../router.js'
import { createArticleRouter, type CreateArticleRouterOptions } from '../router.js'

const SETUP_DIR = fileURLToPath(new URL('../__setup__', import.meta.url))
const INDEX_PATH = fileURLToPath(new URL('../index.ts', import.meta.url))
const ROUTER_PATH = fileURLToPath(new URL('../router.ts', import.meta.url))

function moduleDoc(source: string): string {
  return source.slice(source.indexOf('/**'), source.indexOf('*/')).replace(/^ \* ?/gm, '')
}

function compileConsumer(code: string): Array<{ code: number; message: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'article-first-read-'))
  try {
    const file = join(dir, 'consumer.mts')
    writeFileSync(file, code, 'utf8')
    const program = ts.createProgram([file], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: ['node'],
    })
    return ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('first-read contract documentation and exports', () => {
  it('exposes every documented symbol at its exact import path without invented aliases', () => {
    // /express exports
    expect(typeof expressExports.createArticleRouter).toBe('function')
    expect(typeof expressExports.createArticleRouter.follows).toBe('function')
    expect(typeof expressExports.createArticleRouter.reactions).toBe('function')
    expect(typeof expressExports.createArticleFollowsRouter).toBe('function')
    expect(typeof expressExports.createArticleReactionsRouter).toBe('function')

    // Root exports
    expect(rootExports.registerArticleResourceAccess).toBe(registerArticleResourceAccess)
    expect(typeof registerArticleResourceAccess).toBe('function')
    expect(typeof rootExports.getArticleBySlug).toBe('function')
    expect(typeof rootExports.allTags).toBe('function')
    expect(typeof rootExports.createArticle).toBe('function')
    expect(typeof rootExports.updateArticle).toBe('function')
    expect(typeof rootExports.deleteArticle).toBe('function')
    expect(typeof rootExports.listArticles).toBe('function')
    expect(typeof rootExports.createArticleHandlers).toBe('function')
    expect(rootExports.ARTICLE_LIMITS).toBe(ARTICLE_LIMITS)

    // No fake compatibility aliases for invented names
    const rootRecord = rootExports as Record<string, unknown>
    const expressRecord = expressExports as Record<string, unknown>
    for (const invented of [
      'ArticleRouterOptions',
      'registerArticleAccessPolicy',
      'findArticleBySlug',
      'getArticle',
      'initializeSearch',
    ]) {
      expect(invented in rootRecord).toBe(false)
      expect(invented in expressRecord).toBe(false)
    }
  })

  it('consolidates the first-read table and named Validation Limits section without em-dashes', () => {
    const raw = readFileSync(INDEX_PATH, 'utf8')
    expect(raw.includes('\u2014')).toBe(false)

    const doc = moduleDoc(raw)
    const beforeFirstH2 = doc.split('\n## ')[0] ?? ''

    // Must fit comfortably under the 4,000-char intro budget even after Prettier table padding.
    expect(beforeFirstH2.length).toBeLessThan(3_200)
    expect(beforeFirstH2).toContain('**First-Read Import & Behavior Table:**')
    expect(beforeFirstH2).toContain('@molecule/api-resource-article/express')
    expect(beforeFirstH2).toContain('createArticleRouter')
    expect(beforeFirstH2).toContain('CreateArticleRouterOptions')
    expect(beforeFirstH2).toContain('registerArticleResourceAccess')
    expect(beforeFirstH2).toContain('getArticleBySlug')
    expect(beforeFirstH2).toContain('allTags')
    expect(beforeFirstH2).toContain('createArticle')
    expect(beforeFirstH2).toContain('updateArticle')
    expect(beforeFirstH2).toContain('deleteArticle')
    expect(beforeFirstH2).toContain('listArticles')
    expect(beforeFirstH2).toContain('PaginatedArticles')
    expect(beforeFirstH2).toContain('PaginatedResponse<Article>')
    expect(beforeFirstH2).toContain('TagCount[]')
    expect(beforeFirstH2).toContain('preserveSlug')
    expect(beforeFirstH2).toMatch(/status=draft\\\|all.*viewer/i)
    expect(beforeFirstH2).toMatch(/metadataSchema/i)
    expect(beforeFirstH2).toContain("typeof value === 'string'")
    expect(beforeFirstH2).toMatch(/@molecule\/api-search.*ilike/i)
    expect(beforeFirstH2).toMatch(/moderate[\s\S]*204[\s\S]*403/i)
    expect(doc).toMatch(/status=all.*viewer/i)

    // Named validation section listing every real ARTICLE_LIMITS constant and exact value.
    const validationMatch = doc.match(/## Validation Limits\n([\s\S]*?)(?:\n## |\n@module)/)
    expect(validationMatch).not.toBeNull()
    const validationSection = validationMatch![1]!
    expect(validationSection).toContain('ARTICLE_LIMITS.titleMax')
    expect(validationSection).toContain('`300`')
    expect(validationSection).toContain('ARTICLE_LIMITS.descriptionMax')
    expect(validationSection).toContain('`1_000`')
    expect(validationSection).toContain('ARTICLE_LIMITS.bodyMax')
    expect(validationSection).toContain('`200_000`')
    expect(validationSection).toContain('ARTICLE_LIMITS.tagMaxLength')
    expect(validationSection).toContain('`50`')
    expect(validationSection).toContain('ARTICLE_LIMITS.tagMaxCount')
    expect(validationSection).toContain('`20`')
    expect(validationSection).toContain('ARTICLE_LIMITS.metadataMaxBytes')
    expect(validationSection).toContain('`16_384`')
  })

  it(
    'compiles first-read router and direct-service examples cleanly under strict TypeScript',
    { timeout: 20_000 },
    () => {
      const rootImport = JSON.stringify(INDEX_PATH.replace(/\.ts$/, '.js'))
      const expressImport = JSON.stringify(ROUTER_PATH.replace(/\.ts$/, '.js'))
      const diagnostics = compileConsumer(`
      import {
        ARTICLE_LIMITS,
        allTags,
        createArticle,
        deleteArticle,
        getArticleBySlug,
        listArticles,
        registerArticleResourceAccess,
        updateArticle,
        type Article,
        type PaginatedArticles,
        type TagCount,
      } from ${rootImport}
      import {
        createArticleRouter,
        type CreateArticleRouterOptions,
      } from ${expressImport}

      const routerOptions: CreateArticleRouterOptions = {
        preserveSlug: 'published',
        enableFeed: false,
        enableFavorites: false,
        rateLimit: false,
        registerAccessPolicy: true,
      }
      export const router = createArticleRouter(routerOptions)

      export async function smoke(authorId: string): Promise<{
        page: PaginatedArticles
        tags: TagCount[]
        single: Article | null
        maxTitle: number
      }> {
        registerArticleResourceAccess()
        const created = await createArticle(authorId, {
          title: 'First Read',
          body: 'Markdown body',
          tagList: ['news'],
        })
        await updateArticle(created.slug, authorId, {
          title: 'First Read Revised',
          preserveSlug: 'published',
        })
        const page = await listArticles({ status: 'published', limit: 20, offset: 0 })
        const tags = await allTags()
        const single = await getArticleBySlug(created.slug, authorId)
        await deleteArticle(created.slug, authorId)
        return { page, tags, single, maxTitle: ARTICLE_LIMITS.titleMax }
      }
    `)
      expect(diagnostics).toEqual([])
    },
  )
})

describe('documented HTTP and service response shapes, defaults, access, and limits', () => {
  let directory: string
  let previousPath: string | undefined
  let pool: ReturnType<typeof createPool>
  let closeServer: (() => Promise<void>) | undefined
  let call: (
    path: string,
    method?: string,
    userId?: string,
    body?: unknown,
  ) => Promise<{ status: number; body: unknown }>

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'article-first-read-http-'))
    const migrations = join(directory, 'migrations')
    mkdirSync(migrations)
    const sqlFiles = readdirSync(SETUP_DIR)
      .filter((file) => file.endsWith('.sql'))
      .sort()
    sqlFiles.forEach((file, index) => {
      copyFileSync(join(SETUP_DIR, file), join(migrations, `${index + 1}-${file}`))
    })
    const dbPath = join(directory, 'test.db')
    previousPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = dbPath
    await createMigrator(migrations)()
    pool = createPool({ path: dbPath })
    setPool(pool)
    setStore(createStore(pool))

    const routerOptions: CreateArticleRouterOptions = { rateLimit: false }
    const app = express()
    app.use(express.json({ limit: '1mb' }))
    app.use((req, res, next) => {
      const userId = req.header('X-Test-User')
      if (userId) res.locals.session = { userId }
      next()
    })
    app.use(createArticleRouter(routerOptions))

    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('HTTP server did not bind')
    const origin = `http://127.0.0.1:${address.port}`
    call = async (path, method = 'GET', userId, body) => {
      const res = await fetch(origin + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(userId ? { 'X-Test-User': userId } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await res.text()
      const isJson = res.headers.get('content-type')?.includes('application/json') ?? false
      return {
        status: res.status,
        body: text && isJson ? (JSON.parse(text) as unknown) : undefined,
      }
    }
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => (err ? reject(err) : resolve()))
      })
  })

  afterEach(async () => {
    if (closeServer) {
      await closeServer()
      closeServer = undefined
    }
    await pool.end()
    if (previousPath === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = previousPath
    rmSync(directory, { recursive: true, force: true })
  })

  it('returns PaginatedArticles on GET /articles and bare TagCount[] on GET /articles/tags, excluding drafts', async () => {
    const pub = await call('/articles', 'POST', 'alice', {
      title: 'Public Release',
      body: 'Body content',
      tagList: ['Release', 'TypeScript'],
    })
    expect(pub.status).toBe(201)
    expect((pub.body as { status: string }).status).toBe('published')

    const draft = await call('/articles', 'POST', 'alice', {
      title: 'Private Draft',
      body: 'Draft content',
      tagList: ['SecretTag'],
      status: 'draft',
    })
    expect(draft.status).toBe(201)
    expect((draft.body as { status: string; publishedAt: string | null }).status).toBe('draft')
    expect((draft.body as { publishedAt: string | null }).publishedAt).toBeNull()

    // GET /articles returns paginated envelope { data, total, limit, offset } with published only
    const listRes = await call('/articles')
    expect(listRes.status).toBe(200)
    expect(Array.isArray(listRes.body)).toBe(false)
    expect(listRes.body).toMatchObject({
      total: 1,
      limit: 20,
      offset: 0,
    })
    const page = listRes.body as { data: Array<{ slug: string }> }
    expect(page.data).toHaveLength(1)
    expect(page.data[0]?.slug).toBe('public-release')

    // GET /articles/tags and allTags() return a bare TagCount[] array excluding draft-only tags
    const tagsRes = await call('/articles/tags')
    expect(tagsRes.status).toBe(200)
    expect(Array.isArray(tagsRes.body)).toBe(true)
    expect(tagsRes.body).toEqual([
      { tag: 'Release', count: 1 },
      { tag: 'TypeScript', count: 1 },
    ])
    expect(await allTags()).toEqual(tagsRes.body)
  })

  it('enforces draft privacy (404/401/403) and author-only published edits/deletes (403)', async () => {
    const pub = await call('/articles', 'POST', 'alice', {
      title: 'Published Guide',
      body: 'Guide body',
    })
    const draft = await call('/articles', 'POST', 'alice', {
      title: 'Hidden Draft',
      body: 'Draft body',
      status: 'draft',
    })
    const pubSlug = (pub.body as { slug: string }).slug
    const draftSlug = (draft.body as { slug: string }).slug

    // Draft visibility: non-author gets 404 (no draft-slug oracle), author gets 200
    expect((await call(`/articles/${draftSlug}`)).status).toBe(404)
    expect((await call(`/articles/${draftSlug}`, 'GET', 'bob')).status).toBe(404)
    expect((await call(`/articles/${draftSlug}`, 'PUT', 'bob', { title: 'Hijack' })).status).toBe(
      404,
    )
    expect((await call(`/articles/${draftSlug}`, 'DELETE', 'bob')).status).toBe(404)
    expect((await call(`/articles/${draftSlug}`, 'GET', 'alice')).status).toBe(200)

    // HTTP status=draft and status=all require auth (401), forbid cross-author (403),
    // and scope results strictly to the authenticated viewer's own articles (including own published on status=all).
    const bobPub = await call('/articles', 'POST', 'bob', {
      title: 'Bob Public Post',
      body: 'Bob body',
    })
    expect(bobPub.status).toBe(201)
    const bobSlug = (bobPub.body as { slug: string }).slug

    expect((await call('/articles?status=draft')).status).toBe(401)
    expect((await call('/articles?status=all')).status).toBe(401)
    expect((await call('/articles?status=draft&authorId=alice', 'GET', 'bob')).status).toBe(403)
    expect((await call('/articles?status=all&authorId=alice', 'GET', 'bob')).status).toBe(403)

    const ownDrafts = await call('/articles?status=draft', 'GET', 'alice')
    expect(ownDrafts.status).toBe(200)
    expect((ownDrafts.body as { total: number }).total).toBe(1)

    const aliceAll = await call('/articles?status=all', 'GET', 'alice')
    expect(aliceAll.status).toBe(200)
    expect(aliceAll.body).toMatchObject({ total: 2 })
    expect((aliceAll.body as { data: Array<{ slug: string }> }).data.map((a) => a.slug)).toEqual([
      draftSlug,
      pubSlug,
    ])

    const bobAll = await call('/articles?status=all', 'GET', 'bob')
    expect(bobAll.status).toBe(200)
    expect(bobAll.body).toMatchObject({ total: 1 })
    expect((bobAll.body as { data: Array<{ slug: string }> }).data.map((a) => a.slug)).toEqual([
      bobSlug,
    ])

    // Default public listing (status=published) includes both Alice's and Bob's published articles.
    const publicList = await call('/articles')
    expect(publicList.status).toBe(200)
    expect(publicList.body).toMatchObject({ total: 2 })

    // Direct listArticles() never throws 401/403
    expect(await listArticles({ status: 'draft' })).toMatchObject({ data: [], total: 0 })

    // Published edits/deletes are author-only (403 to signed-in non-author)
    expect((await call(`/articles/${pubSlug}`, 'PUT', 'bob', { title: 'Nope' })).status).toBe(403)
    expect((await call(`/articles/${pubSlug}`, 'DELETE', 'bob')).status).toBe(403)
    expect((await call(`/articles/${pubSlug}`, 'DELETE', 'alice')).status).toBe(204)
  })

  it('distinguishes router preserveSlug default ("published") from direct updateArticle() re-slugging', async () => {
    const pub = await createArticle('alice', { title: 'Original Published', body: 'Body' })
    const draft = await createArticle('alice', {
      title: 'Original Draft',
      body: 'Body',
      status: 'draft',
    })

    // Router PUT defaults preserveSlug: 'published' -> keeps published slug, re-slugs draft
    const pubHttpUpdate = await call(`/articles/${pub.slug}`, 'PUT', 'alice', {
      title: 'Renamed Published Via HTTP',
    })
    expect(pubHttpUpdate.status).toBe(200)
    expect((pubHttpUpdate.body as { slug: string }).slug).toBe('original-published')

    const draftHttpUpdate = await call(`/articles/${draft.slug}`, 'PUT', 'alice', {
      title: 'Renamed Draft Via HTTP',
    })
    expect(draftHttpUpdate.status).toBe(200)
    expect((draftHttpUpdate.body as { slug: string }).slug).toBe('renamed-draft-via-http')

    // Direct updateArticle() regenerates slug when preserveSlug is omitted
    const directReslug = await updateArticle('original-published', 'alice', {
      title: 'Renamed Published Directly',
    })
    expect(directReslug.status).toBe('ok')
    if (directReslug.status === 'ok') {
      expect(directReslug.article.slug).toBe('renamed-published-directly')
    }

    // Direct updateArticle() preserves slug when preserveSlug: 'published' is passed
    const directPreserved = await updateArticle('renamed-published-directly', 'alice', {
      title: 'Renamed Again Preserved',
      preserveSlug: 'published',
    })
    expect(directPreserved.status).toBe('ok')
    if (directPreserved.status === 'ok') {
      expect(directPreserved.article.slug).toBe('renamed-published-directly')
    }
  })

  it('enforces ARTICLE_LIMITS at the HTTP router boundary', async () => {
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 't'.repeat(ARTICLE_LIMITS.titleMax + 1),
          body: 'Valid body',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 'Valid title',
          description: 'd'.repeat(ARTICLE_LIMITS.descriptionMax + 1),
          body: 'Valid body',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 'Valid title',
          body: 'b'.repeat(ARTICLE_LIMITS.bodyMax + 1),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 'Valid title',
          body: 'Valid body',
          tagList: Array.from({ length: ARTICLE_LIMITS.tagMaxCount + 1 }, (_, i) => `tag-${i}`),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 'Valid title',
          body: 'Valid body',
          tagList: ['x'.repeat(ARTICLE_LIMITS.tagMaxLength + 1)],
        })
      ).status,
    ).toBe(400)

    // Verify getArticleBySlug & deleteArticle work with exact limits
    const created = await call('/articles', 'POST', 'alice', {
      title: 't'.repeat(ARTICLE_LIMITS.titleMax),
      body: 'Valid body',
    })
    expect(created.status).toBe(201)
    const slug = (created.body as { slug: string }).slug
    expect((await getArticleBySlug(slug, 'alice'))?.slug).toBe(slug)
    expect((await deleteArticle(slug, 'alice')).status).toBe('ok')
  })

  it('omits client metadata by default and narrows schema-enabled metadata safely', async () => {
    const { z } = await import('zod')

    // Default router strips client-supplied metadata at the HTTP boundary.
    const omitted = await call('/articles', 'POST', 'alice', {
      title: 'Default No Metadata',
      body: 'Body text',
      metadata: { subtitle: 'Ignored without metadataSchema' },
    })
    expect(omitted.status).toBe(201)
    expect((omitted.body as { metadata?: Record<string, unknown> }).metadata).toBeUndefined()

    // Opt-in metadataSchema persists validated fields; consumers narrow unknown values before JSX.
    const appWithMeta = express()
    appWithMeta.use(express.json({ limit: '1mb' }))
    appWithMeta.use((req, res, next) => {
      const userId = req.header('X-Test-User')
      if (userId) res.locals.session = { userId }
      next()
    })
    appWithMeta.use(
      createArticleRouter({
        rateLimit: false,
        metadataSchema: z.object({ subtitle: z.string().max(120).optional() }).strict(),
      }),
    )
    const metaServer = appWithMeta.listen(0, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      metaServer.once('listening', resolve)
      metaServer.once('error', reject)
    })
    try {
      const addr = metaServer.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
      const base = `http://127.0.0.1:${addr.port}`

      const invalid = await fetch(`${base}/articles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test-User': 'alice' },
        body: JSON.stringify({
          title: 'Bad Metadata',
          body: 'Body text',
          metadata: { unexpected: true },
        }),
      })
      expect(invalid.status).toBe(400)

      const valid = await fetch(`${base}/articles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test-User': 'alice' },
        body: JSON.stringify({
          title: 'Enabled Metadata',
          body: 'Body text',
          metadata: { subtitle: 'Short summary' },
        }),
      })
      expect(valid.status).toBe(201)
      const saved = (await valid.json()) as { metadata?: Record<string, unknown> }
      const rawSubtitle = saved.metadata?.subtitle
      const displaySubtitle = typeof rawSubtitle === 'string' ? rawSubtitle : ''
      expect(displaySubtitle).toBe('Short summary')
    } finally {
      metaServer.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        metaServer.close((err) => (err ? reject(err) : resolve())),
      )
    }

    // Strict TypeScript enforces narrowing Article.metadata values before treating them as string.
    const rootImport = JSON.stringify(INDEX_PATH.replace(/\.ts$/, '.js'))
    const unnarrowed = compileConsumer(`
      import type { Article } from ${rootImport}
      export function readSubtitle(article: Article): string {
        return article.metadata?.subtitle ?? ''
      }
    `)
    expect(unnarrowed.some((d) => d.code === 2322)).toBe(true)

    const narrowed = compileConsumer(`
      import type { Article, PaginatedArticles, TagCount } from ${rootImport}
      export function summarize(article: Article, page: PaginatedArticles, tags: TagCount[]): string {
        const value = article.metadata?.subtitle
        const subtitle = typeof value === 'string' ? value : ''
        return subtitle + ':' + String(page.total) + ':' + String(tags.length)
      }
    `)
    expect(narrowed).toEqual([])
  })

  it('scopes listArticles non-throwing guarantee to auth filtering and documents createSchema/updateSchema metadata override', async () => {
    const { z } = await import('zod')

    // 1. Direct listArticles() auth filtering never throws:
    //    - status='draft' without viewerId or cross-author returns empty page
    //    - status='all' without viewerId or cross-author falls back to published-only
    await createArticle('alice', {
      title: 'Alice Public',
      body: 'Public body',
      status: 'published',
    })
    await createArticle('alice', { title: 'Alice Draft', body: 'Draft body', status: 'draft' })

    expect(await listArticles({ status: 'draft' })).toMatchObject({ data: [], total: 0 })
    expect(
      await listArticles({ status: 'draft', authorId: 'alice', viewerId: 'bob' }),
    ).toMatchObject({ data: [], total: 0 })

    const anonAll = await listArticles({ status: 'all' })
    expect(anonAll.total).toBe(1)
    expect(anonAll.data.map((a) => a.status)).toEqual(['published'])

    const crossAuthorAll = await listArticles({
      status: 'all',
      authorId: 'alice',
      viewerId: 'bob',
    })
    expect(crossAuthorAll.total).toBe(1)
    expect(crossAuthorAll.data.map((a) => a.status)).toEqual(['published'])

    // 2. listArticles() DOES throw ArticleFeatureUnavailableError when requireFavoritesStorage: true
    //    and the optional reactions table is absent.
    await expect(
      listArticles({ favoritedBy: 'u', requireFavoritesStorage: true }),
    ).rejects.toBeInstanceOf(ArticleFeatureUnavailableError)

    // 3. A router given a full createSchema accepting metadata persists metadata even without metadataSchema.
    const appWithFullSchema = express()
    appWithFullSchema.use(express.json({ limit: '1mb' }))
    appWithFullSchema.use((req, res, next) => {
      const userId = req.header('X-Test-User')
      if (userId) res.locals.session = { userId }
      next()
    })
    appWithFullSchema.use(
      createArticleRouter({
        rateLimit: false,
        createSchema: createArticleSchema.extend({
          metadata: z.object({ subtitle: z.string().max(120) }).optional(),
        }),
      }),
    )
    const fullSchemaServer = appWithFullSchema.listen(0, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      fullSchemaServer.once('listening', resolve)
      fullSchemaServer.once('error', reject)
    })
    try {
      const addr = fullSchemaServer.address()
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
      const res = await fetch(`http://127.0.0.1:${addr.port}/articles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test-User': 'alice' },
        body: JSON.stringify({
          title: 'Full Schema Metadata',
          body: 'Body content',
          metadata: { subtitle: 'Accepted via createSchema' },
        }),
      })
      expect(res.status).toBe(201)
      const created = (await res.json()) as { metadata?: Record<string, unknown> }
      expect(created.metadata).toEqual({ subtitle: 'Accepted via createSchema' })
    } finally {
      fullSchemaServer.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        fullSchemaServer.close((err) => (err ? reject(err) : resolve())),
      )
    }

    // 4. Module JSDoc must not overstate listArticles() as unconditionally non-throwing
    //    or describe default metadata omission as an absolute router rule.
    const raw = readFileSync(INDEX_PATH, 'utf8')
    const doc = moduleDoc(raw)
    expect(doc).not.toContain('`listArticles()` never throws')
    expect(doc).not.toContain('Router omits `metadata` unless `metadataSchema` is set')
    expect(doc).not.toContain('`metadata` requires `metadataSchema` on the router')
    expect(doc).toMatch(/listArticles\(\).*auth.*never throws/i)
    expect(doc).toMatch(/published-only/i)
    expect(doc).toMatch(/ArticleFeatureUnavailableError/)
    expect(doc).toMatch(/default[\s\S]*omit[\s\S]*metadata[\s\S]*createSchema/i)
  })
})
