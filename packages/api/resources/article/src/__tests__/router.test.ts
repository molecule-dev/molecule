import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import express, { type RequestHandler } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { bond, unbond } from '@molecule/api-bond'
import { setPool, setStore } from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import * as portableHandlers from '../handlers/index.js'
import * as rootArticle from '../index.js'
import {
  ARTICLE_LIMITS,
  ArticleFeatureUnavailableError,
  assertArticleFeaturePackage,
  checkArticleResourceAccess,
  createArticleSchema,
  listArticles,
  resolveArticleResourceId,
  updateArticleSchema,
  verifyArticleFeatureAvailability,
} from '../index.js'
import { createArticleRouter, type CreateArticleRouterOptions } from '../router.js'

const RESOURCE_ACCESS_POLICIES_KEY = Symbol.for('@molecule/api-resource/access-policies')
const RESOURCE_ID_RESOLVERS_KEY = Symbol.for('@molecule/api-resource/id-resolvers')

function getPolicyMap(): Map<string, unknown> | undefined {
  return (
    globalThis as typeof globalThis & {
      [RESOURCE_ACCESS_POLICIES_KEY]?: Map<string, unknown>
    }
  )[RESOURCE_ACCESS_POLICIES_KEY]
}

function getResolverMap(): Map<string, unknown> | undefined {
  return (
    globalThis as typeof globalThis & {
      [RESOURCE_ID_RESOLVERS_KEY]?: Map<string, unknown>
    }
  )[RESOURCE_ID_RESOLVERS_KEY]
}

async function mountRouter(
  router: express.Router,
  extraRouters: express.Router[] = [],
): Promise<{
  origin: string
  close: () => Promise<void>
  call: (
    path: string,
    method?: string,
    userId?: string,
    body?: unknown,
  ) => Promise<{ status: number; body: Record<string, unknown> | unknown[] | undefined }>
}> {
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const userId = req.header('X-Test-User')
    if (userId) res.locals.session = { userId }
    next()
  })
  for (const extra of extraRouters) app.use(extra)
  app.use(router)

  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('HTTP fixture did not listen')
  const origin = `http://127.0.0.1:${address.port}`

  const call = async (path: string, method = 'GET', userId?: string, body?: unknown) => {
    const response = await fetch(origin + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(userId ? { 'X-Test-User': userId } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    const isJson = response.headers.get('content-type')?.includes('application/json') ?? false
    return {
      status: response.status,
      body: text && isJson ? (JSON.parse(text) as Record<string, unknown> | unknown[]) : undefined,
    }
  }

  const close = async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }

  return { origin, close, call }
}

describe('createArticleRouter', () => {
  let directory: string
  let pool: ReturnType<typeof createPool>
  let previousPath: string | undefined
  let cleanups: Array<() => Promise<void>>

  beforeEach(async () => {
    cleanups = []
    unbond('rate-limit')
    directory = mkdtempSync(join(tmpdir(), 'article-router-factory-'))
    const migrations = join(directory, 'migrations')
    mkdirSync(migrations)
    const setup = new URL('../__setup__/', import.meta.url)
    const sqlFiles = [
      ...readdirSync(setup)
        .filter((file) => file.endsWith('.sql'))
        .sort()
        .map((file) => new URL(file, setup)),
      new URL('../../../follow/src/__setup__/follows.sql', import.meta.url),
      new URL('../../../reaction/src/__setup__/reactions.sql', import.meta.url),
    ]
    sqlFiles.forEach((src, index) => {
      copyFileSync(src, join(migrations, `${index + 1}-${src.pathname.split('/').pop()}`))
    })
    const dbPath = join(directory, 'test.db')
    previousPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = dbPath
    await createMigrator(migrations)()
    pool = createPool({ path: dbPath })
    setPool(pool)
    setStore(createStore(pool))
  })

  afterEach(async () => {
    unbond('rate-limit')
    for (const close of cleanups) await close()
    await pool.end()
    if (previousPath === undefined) delete process.env.SQLITE_PATH
    else process.env.SQLITE_PATH = previousPath
    rmSync(directory, { recursive: true, force: true })
  })

  async function start(options?: CreateArticleRouterOptions) {
    const mounted = await mountRouter(createArticleRouter(options))
    cleanups.push(mounted.close)
    return mounted
  }

  it('enforces default security invariants: auth, draft privacy, metadata stripping, static route order, and cascade delete', async () => {
    const { call } = await start()

    // Unauthenticated write routes return 401.
    expect(
      (await call('/articles', 'POST', undefined, { title: 'Hi', body: 'World' })).status,
    ).toBe(401)

    // Optional feed and favorite routes are disabled by default (explicit opt-in required).
    expect((await call('/articles/feed')).status).toBe(404)

    // Blank body rejected with 400.
    expect((await call('/articles', 'POST', 'alice', { title: 'Hi', body: '   ' })).status).toBe(
      400,
    )

    // Default create omits unconstrained client metadata and defaults status to published.
    const created = await call('/articles', 'POST', 'alice', {
      title: 'Feed',
      body: 'Published post',
      tagList: ['news'],
      metadata: { injected: 'should-be-stripped' },
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({
      slug: 'feed-2',
      status: 'published',
      tagList: ['news'],
    })
    expect(created.body).not.toHaveProperty('metadata')

    // Static /articles/tags is reachable before /:slug.
    expect((await call('/articles/tags')).body).toEqual([{ tag: 'news', count: 1 }])

    // Optional favorite routes stay unmounted by default, and ?favoritedBy= is ignored.
    expect((await call('/articles/feed-2/favorite', 'POST', 'bob')).status).toBe(404)
    expect((await call('/articles?favoritedBy=nobody')).body).toMatchObject({ total: 1 })

    // Explicit opt-in enables feed, favorites, and ?favoritedBy=.
    const optedIn = await start({ enableFeed: true, enableFavorites: true })
    expect((await optedIn.call('/articles/feed')).status).toBe(401)
    expect((await optedIn.call('/articles/feed', 'GET', 'bob')).status).toBe(200)
    const fav = await optedIn.call('/articles/feed-2/favorite', 'POST', 'bob')
    expect(fav.status).toBe(200)
    expect(fav.body).toMatchObject({ favorited: true, favoritesCount: 1 })
    const favList = await optedIn.call('/articles?favoritedBy=bob')
    expect(favList.body).toMatchObject({ total: 1 })

    // Draft privacy: 401 unauthenticated, 403 cross-author on list, 404 on read/update/delete by non-author.
    const draft = await call('/articles', 'POST', 'alice', {
      title: 'Secret Plan',
      body: 'Eyes only',
      status: 'draft',
    })
    expect(draft.status).toBe(201)
    const draftSlug = (draft.body as { slug: string }).slug

    expect((await call('/articles?status=draft')).status).toBe(401)
    expect((await call('/articles?status=all')).status).toBe(401)
    expect((await call('/articles?status=draft&authorId=alice', 'GET', 'bob')).status).toBe(403)
    expect((await call('/articles?status=all&authorId=alice', 'GET', 'bob')).status).toBe(403)
    expect((await call(`/articles/${draftSlug}`, 'GET', 'bob')).status).toBe(404)
    expect((await call(`/articles/${draftSlug}`, 'PUT', 'bob', { title: 'Hacked' })).status).toBe(
      404,
    )
    expect((await call(`/articles/${draftSlug}`, 'DELETE', 'bob')).status).toBe(404)

    // Published authorship checks return 403 for another user.
    expect((await call('/articles/feed-2', 'PUT', 'bob', { title: 'Hacked' })).status).toBe(403)
    expect((await call('/articles/feed-2', 'DELETE', 'bob')).status).toBe(403)

    // Published slug stays stable on title edit by default (preserveSlug: 'published'), while draft re-slugs.
    const editedPublished = await call('/articles/feed-2', 'PUT', 'alice', {
      title: 'Renamed Published',
    })
    expect(editedPublished.status).toBe(200)
    expect(editedPublished.body).toMatchObject({ slug: 'feed-2', title: 'Renamed Published' })

    const editedDraft = await call(`/articles/${draftSlug}`, 'PUT', 'alice', {
      title: 'Renamed Secret Plan',
    })
    expect(editedDraft.status).toBe(200)
    expect(editedDraft.body).toMatchObject({ slug: 'renamed-secret-plan' })

    // Author deletes both articles -> 204 and gone.
    expect((await call('/articles/feed-2', 'DELETE', 'alice')).status).toBe(204)
    expect((await call('/articles/feed-2')).status).toBe(404)
    expect((await call('/articles/renamed-secret-plan', 'DELETE', 'alice')).status).toBe(204)
  })

  it('allowlists structured metadata via metadataSchema and rejects unknown keys, bad types, and >16KB payloads', async () => {
    const metadataSchema = z
      .object({
        coverImage: z.string().url().optional(),
        subtitle: z.string().max(200).optional(),
      })
      .strict()

    const { call } = await start({ metadataSchema })

    const created = await call('/articles', 'POST', 'alice', {
      title: 'Illustrated Guide',
      body: 'Full story',
      metadata: { coverImage: 'https://example.com/cover.jpg', subtitle: 'A visual tour' },
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({
      slug: 'illustrated-guide',
      metadata: { coverImage: 'https://example.com/cover.jpg', subtitle: 'A visual tour' },
    })

    // Rejects unknown metadata keys when .strict() is used.
    const unknownKey = await call('/articles', 'POST', 'alice', {
      title: 'Bad Meta',
      body: 'Story',
      metadata: { subtitle: 'Ok', extraKey: 'nope' },
    })
    expect(unknownKey.status).toBe(400)

    // Rejects invalid field types.
    const badUrl = await call('/articles', 'POST', 'alice', {
      title: 'Bad Url',
      body: 'Story',
      metadata: { coverImage: 'not-a-url' },
    })
    expect(badUrl.status).toBe(400)

    // Allows updating allowlisted metadata and rejects unknown keys on PUT.
    const updated = await call('/articles/illustrated-guide', 'PUT', 'alice', {
      metadata: { subtitle: 'Second edition' },
    })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ metadata: { subtitle: 'Second edition' } })

    const badPut = await call('/articles/illustrated-guide', 'PUT', 'alice', {
      metadata: { forbidden: true },
    })
    expect(badPut.status).toBe(400)

    // Enforces 16 KB serialized UTF-8 byte ceiling even when metadataSchema has no .max().
    const unbounded = await start({
      metadataSchema: z.object({ notes: z.string() }).strict(),
    })
    const oversized = await unbounded.call('/articles', 'POST', 'alice', {
      title: 'Huge Meta',
      body: 'Story',
      metadata: { notes: 'x'.repeat(ARTICLE_LIMITS.metadataMaxBytes) },
    })
    expect(oversized.status).toBe(400)
  })

  it('supports createSchema, updateSchema, and preserveSlug overrides', async () => {
    const { call } = await start({
      createSchema: createArticleSchema.extend({
        description: z.string().trim().min(5),
      }),
      updateSchema: updateArticleSchema.omit({ metadata: true }),
      preserveSlug: false,
    })

    // Custom createSchema rejects missing/short description.
    expect(
      (await call('/articles', 'POST', 'alice', { title: 'Post', body: 'Body', description: 'hi' }))
        .status,
    ).toBe(400)

    const created = await call('/articles', 'POST', 'alice', {
      title: 'Original Title',
      description: 'Valid summary text',
      body: 'Body content',
    })
    expect(created.status).toBe(201)

    // preserveSlug: false re-slugs published articles on title change.
    const renamed = await call('/articles/original-title', 'PUT', 'alice', {
      title: 'New Headline',
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body).toMatchObject({ slug: 'new-headline' })
  })

  it('preserves tag case across HTTP routes, supports omitted and explicit /articles/tags limits, and allows schema overrides', async () => {
    const { call } = await start()

    // Default HTTP schema rejects blank tags and counts above ARTICLE_LIMITS.tagMaxCount (20).
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 'Blank Tag',
          body: 'Body',
          tagList: ['   '],
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 'Too Many Tags',
          body: 'Body',
          tagList: Array.from({ length: ARTICLE_LIMITS.tagMaxCount + 1 }, (_, i) => `t-${i}`),
        })
      ).status,
    ).toBe(400)

    // Create trims, deduplicates exact matches, and preserves mixed casing in first-seen order.
    const created = await call('/articles', 'POST', 'alice', {
      title: 'Mixed Case Post',
      body: 'Body content',
      tagList: ['  TypeScript  ', 'typescript', 'TypeScript', 'NodeJS'],
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({
      tagList: ['TypeScript', 'typescript', 'NodeJS'],
    })

    // ?tag= matches exact stored casing.
    expect((await call('/articles?tag=TypeScript')).body).toMatchObject({ total: 1 })
    expect((await call('/articles?tag=typescript')).body).toMatchObject({ total: 1 })
    expect((await call('/articles?tag=TYPESCRIPT')).body).toMatchObject({ total: 0 })

    // Seed > 20 distinct tags across a second article to verify omitted vs explicit ?limit= on GET /articles/tags.
    const moreTags = Array.from({ length: 20 }, (_, i) => `Tag-${String(i).padStart(2, '0')}`)
    expect(
      (
        await call('/articles', 'POST', 'alice', {
          title: 'Many Tags Post',
          body: 'Body content',
          tagList: moreTags,
        })
      ).status,
    ).toBe(201)

    const allTagsRes = await call('/articles/tags')
    expect(allTagsRes.status).toBe(200)
    const allTagItems = allTagsRes.body as Array<{ tag: string; count: number }>
    expect(allTagItems.length).toBe(23)
    expect(allTagItems.map((entry) => entry.tag)).toEqual(
      expect.arrayContaining(['TypeScript', 'typescript', 'NodeJS', 'Tag-00', 'Tag-19']),
    )

    const cappedTagsRes = await call('/articles/tags?limit=2')
    expect(cappedTagsRes.status).toBe(200)
    expect((cappedTagsRes.body as Array<{ tag: string; count: number }>).length).toBe(2)

    // Adjustable createSchema/updateSchema lets callers customize tag transforms or limits.
    const lowerTagList = z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .transform((tag) => tag.toLowerCase()),
      )
      .max(2)
      .optional()
    const custom = await start({
      createSchema: createArticleSchema.extend({ tagList: lowerTagList }),
      updateSchema: updateArticleSchema.extend({ tagList: lowerTagList }),
    })

    expect(
      (
        await custom.call('/articles', 'POST', 'alice', {
          title: 'Exceeds Custom Cap',
          body: 'Body',
          tagList: ['a', 'b', 'c'],
        })
      ).status,
    ).toBe(400)

    const folded = await custom.call('/articles', 'POST', 'alice', {
      title: 'Custom Normalized Post',
      body: 'Body',
      tagList: ['  React  ', 'react'],
    })
    expect(folded.status).toBe(201)
    expect(folded.body).toMatchObject({ tagList: ['react'] })
  })

  it('respects enableFeed, enableFavorites, enableFavoritesFilter, and sub-router factories', async () => {
    const standalone = await start({ enableFeed: false, enableFavorites: false })
    const created = await standalone.call('/articles', 'POST', 'alice', {
      title: 'Standalone Post',
      body: 'No feed or favorites mounted',
    })
    expect(created.status).toBe(201)
    expect((await standalone.call('/articles/feed', 'GET', 'bob')).status).toBe(404)
    expect(
      (await standalone.call('/articles/standalone-post/favorite', 'POST', 'bob')).status,
    ).toBe(404)
    // When favorites filter is disabled, ?favoritedBy= is ignored instead of returning an empty set.
    const listIgnored = await standalone.call('/articles?favoritedBy=nobody')
    expect(listIgnored.body).toMatchObject({ total: 1 })

    // Sub-router factories mount feed and favorite routes separately alongside enableFavoritesFilter.
    const split = await mountRouter(
      createArticleRouter({
        enableFeed: false,
        enableFavorites: false,
        enableFavoritesFilter: true,
      }),
      [createArticleRouter.follows(), createArticleRouter.reactions()],
    )
    cleanups.push(split.close)

    expect((await split.call('/articles/feed', 'GET', 'bob')).status).toBe(200)
    expect((await split.call('/articles/standalone-post/favorite', 'POST', 'bob')).status).toBe(200)
    expect((await split.call('/articles?favoritedBy=bob')).body).toMatchObject({ total: 1 })
    expect((await split.call('/articles?favoritedBy=nobody')).body).toMatchObject({ total: 0 })
  })

  it('respects registerAccessPolicy and rateLimit options (default, false, and custom middleware)', async () => {
    const policies = getPolicyMap()
    policies?.clear()
    createArticleRouter({ registerAccessPolicy: false })
    expect(getPolicyMap()?.has('article')).toBe(false)

    createArticleRouter({ registerAccessPolicy: true })
    expect(getPolicyMap()?.has('article')).toBe(true)

    // Default rateLimit: true enforces a bonded rate-limit provider (429 when exhausted).
    const consume = vi.fn().mockResolvedValue({
      allowed: false,
      total: 1,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
      retryAfter: 60,
    })
    bond('rate-limit', { consume })

    const limited = await start()
    expect(
      (await limited.call('/articles', 'POST', 'alice', { title: 'Blocked', body: 'Body' })).status,
    ).toBe(429)
    expect(consume).toHaveBeenCalled()

    // rateLimit: false bypasses the bonded limiter.
    const unlimited = await start({ rateLimit: false })
    expect(
      (await unlimited.call('/articles', 'POST', 'alice', { title: 'Allowed', body: 'Body' }))
        .status,
    ).toBe(201)

    // Custom RequestHandler middleware runs on write routes.
    const customSpy = vi.fn<RequestHandler>((_req, _res, next) => next())
    const custom = await start({ rateLimit: customSpy })
    expect(
      (await custom.call('/articles', 'POST', 'alice', { title: 'Custom RL', body: 'Body' }))
        .status,
    ).toBe(201)
    expect(customSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps the root entry point free of Express router exports (M7)', () => {
    expect('createArticleRouter' in rootArticle).toBe(false)
    expect('createArticleFollowsRouter' in rootArticle).toBe(false)
    expect('createArticleReactionsRouter' in rootArticle).toBe(false)
  })

  it('preserves pre-registered custom policies when createArticleRouter runs (M8)', () => {
    getPolicyMap()?.clear()
    getResolverMap()?.clear()

    const customPolicy = vi.fn(() => true)
    const policies =
      getPolicyMap() ??
      ((globalThis as Record<symbol, Map<string, unknown>>)[RESOURCE_ACCESS_POLICIES_KEY] =
        new Map())
    policies.set('article', customPolicy)

    createArticleRouter({ registerAccessPolicy: true })
    expect(getPolicyMap()?.get('article')).toBe(customPolicy)
    expect(getPolicyMap()?.has('articles')).toBe(true)
    expect(getResolverMap()?.has('article')).toBe(true)
  })

  it('validates metadata strictly as JSON-compatible plain records and catches serialization and async schema errors (L2)', async () => {
    class CustomBox {
      value = 'boxed'
    }

    const cases: Array<[string, z.ZodType]> = [
      ['Date instance', z.unknown().transform(() => new Date())],
      ['Map instance', z.unknown().transform(() => new Map([['a', 1]]))],
      ['custom class instance', z.unknown().transform(() => new CustomBox())],
      ['nested function', z.unknown().transform(() => ({ fn: () => 1 }))],
      ['nested symbol value', z.unknown().transform(() => ({ s: Symbol('x') }))],
      ['symbol property key', z.unknown().transform(() => ({ [Symbol('k')]: 'v' }))],
      ['explicit undefined value', z.unknown().transform(() => ({ missing: undefined }))],
      ['NaN number', z.unknown().transform(() => ({ count: Number.NaN }))],
      ['Infinity number', z.unknown().transform(() => ({ count: Number.POSITIVE_INFINITY }))],
      [
        'circular object',
        z.unknown().transform(() => {
          const obj: Record<string, unknown> = {}
          obj.self = obj
          return obj
        }),
      ],
      [
        'throwing getter',
        z.unknown().transform(() =>
          Object.defineProperty({}, 'boom', {
            enumerable: true,
            get() {
              throw new Error('getter exploded')
            },
          }),
        ),
      ],
    ]

    for (const [label, transformSchema] of cases) {
      const mounted = await start({ metadataSchema: transformSchema })
      const res = await mounted.call('/articles', 'POST', 'alice', {
        title: `Meta ${label}`,
        body: 'Body text',
        metadata: { trigger: true },
      })
      expect(res.status, `expected 400 for ${label}`).toBe(400)
    }

    // Also enforces JSON-record bounds when custom createSchema/updateSchema bypass metadataSchema.
    const customSchemaRouter = await start({
      createSchema: z.object({
        title: z.string(),
        body: z.string(),
        metadata: z.unknown().transform(() => new Date()),
      }),
      updateSchema: z.object({
        metadata: z.unknown().transform(() => ({ bad: Number.NaN })),
      }),
    })
    expect(
      (
        await customSchemaRouter.call('/articles', 'POST', 'alice', {
          title: 'Bad custom create',
          body: 'Body',
          metadata: {},
        })
      ).status,
    ).toBe(400)

    const validArticle = await (
      await start()
    ).call('/articles', 'POST', 'alice', {
      title: 'Valid for custom put',
      body: 'Body',
    })
    const validSlug = (validArticle.body as { slug: string }).slug
    expect(
      (
        await customSchemaRouter.call(`/articles/${validSlug}`, 'PUT', 'alice', {
          metadata: {},
        })
      ).status,
    ).toBe(400)

    // Async schemas: resolving refinements work normally (201 on true, 400 on false),
    // while rejecting refinements return structured 500 JSON with zero unhandledRejection events.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const resolvingAsync = await start({
        metadataSchema: z
          .object({ tag: z.string() })
          .refine(async (value) => value.tag === 'allowed', { message: 'tag rejected' }),
      })
      expect(
        (
          await resolvingAsync.call('/articles', 'POST', 'alice', {
            title: 'Async Resolve Pass',
            body: 'Body',
            metadata: { tag: 'allowed' },
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await resolvingAsync.call('/articles', 'POST', 'alice', {
            title: 'Async Resolve Fail',
            body: 'Body',
            metadata: { tag: 'denied' },
          })
        ).status,
      ).toBe(400)

      const rejectingAsync = await start({
        metadataSchema: z.object({ tag: z.string() }).refine(async () => {
          throw new Error('async refinement exploded')
        }),
      })
      const asyncPost = await rejectingAsync.call('/articles', 'POST', 'alice', {
        title: 'Async Reject Post',
        body: 'Body',
        metadata: { tag: 'x' },
      })
      expect(asyncPost.status).toBe(500)
      expect(asyncPost.body).toMatchObject({ errorKey: 'article.error.invalidSchema' })

      const asyncPut = await rejectingAsync.call(`/articles/${validSlug}`, 'PUT', 'alice', {
        metadata: { tag: 'x' },
      })
      expect(asyncPut.status).toBe(500)
      expect(asyncPut.body).toMatchObject({ errorKey: 'article.error.invalidSchema' })

      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('registers beforeSlugRoutes ahead of /articles/:slug so static custom routes are never shadowed (L3)', async () => {
    const { call } = await start({
      beforeSlugRoutes: (router) => {
        router.get('/articles/featured', (_req, res) => {
          res.json({ featured: true })
        })
      },
    })

    const featured = await call('/articles/featured')
    expect(featured.status).toBe(200)
    expect(featured.body).toEqual({ featured: true })

    // Normal /:slug routes still work alongside custom static routes.
    const created = await call('/articles', 'POST', 'alice', {
      title: 'Regular Story',
      body: 'Full story body',
    })
    expect(created.status).toBe(201)
    const slug = (created.body as { slug: string }).slug
    expect((await call(`/articles/${slug}`)).status).toBe(200)
  })

  it('enforces router vs direct listArticles() contract, query params/pagination, and comment access policy', async () => {
    const { call } = await start()

    const alicePub = await call('/articles', 'POST', 'alice', {
      title: 'Alpha Guide',
      body: 'Searchable needle body',
      tagList: ['TypeScript'],
      status: 'published',
    })
    const aliceDraft = await call('/articles', 'POST', 'alice', {
      title: 'Alpha Secret Draft',
      body: 'Private draft needle',
      tagList: ['TypeScript'],
      status: 'draft',
    })
    const bobPub = await call('/articles', 'POST', 'bob', {
      title: 'Beta Release',
      body: 'Another published post',
      tagList: ['Node'],
      status: 'published',
    })
    expect(alicePub.status).toBe(201)
    expect(aliceDraft.status).toBe(201)
    expect(bobPub.status).toBe(201)

    const alicePubRec = alicePub.body as { id: string; slug: string }
    const aliceDraftRec = aliceDraft.body as { id: string; slug: string }
    const bobPubRec = bobPub.body as { id: string; slug: string }

    // Router: invalid status -> 400.
    expect((await call('/articles?status=archived', 'GET', 'alice')).status).toBe(400)

    // Router: signed-in author status=draft returns only own drafts; status=all scopes strictly to
    // the authenticated viewer's own articles (drafts + own published, excluding other authors' published).
    const ownDrafts = await call('/articles?status=draft', 'GET', 'alice')
    expect(ownDrafts.status).toBe(200)
    expect(ownDrafts.body).toMatchObject({ total: 1, limit: 20, offset: 0 })
    expect((ownDrafts.body as { data: Array<{ slug: string }> }).data.map((a) => a.slug)).toEqual([
      aliceDraftRec.slug,
    ])

    const ownAll = await call('/articles?status=all', 'GET', 'alice')
    expect(ownAll.status).toBe(200)
    expect(ownAll.body).toMatchObject({ total: 2, limit: 20, offset: 0 })
    expect((ownAll.body as { data: Array<{ slug: string }> }).data.map((a) => a.slug)).toEqual([
      aliceDraftRec.slug,
      alicePubRec.slug,
    ])

    const ownAllExplicitSelf = await call('/articles?status=all&authorId=alice', 'GET', 'alice')
    expect(ownAllExplicitSelf.status).toBe(200)
    expect(
      (ownAllExplicitSelf.body as { data: Array<{ slug: string }> }).data.map((a) => a.slug),
    ).toEqual([aliceDraftRec.slug, alicePubRec.slug])

    // Bob's status=all returns only Bob's own published article (never Alice's published or draft).
    const bobAll = await call('/articles?status=all', 'GET', 'bob')
    expect(bobAll.status).toBe(200)
    expect(bobAll.body).toMatchObject({ total: 1, limit: 20, offset: 0 })
    expect((bobAll.body as { data: Array<{ slug: string }> }).data.map((a) => a.slug)).toEqual([
      bobPubRec.slug,
    ])

    // Router: combined q, tag, authorId, limit, offset pagination envelope.
    const filtered = await call('/articles?q=needle&tag=TypeScript&authorId=alice&limit=1&offset=0')
    expect(filtered.status).toBe(200)
    expect(filtered.body).toMatchObject({ total: 1, limit: 1, offset: 0 })
    expect((filtered.body as { data: Array<{ slug: string }> }).data.map((a) => a.slug)).toEqual([
      alicePubRec.slug,
    ])

    // Direct listArticles() contrast: never throws on unauthorized draft/all;
    // draft returns empty page, all falls back to published only.
    const directDraftAnon = await listArticles({ status: 'draft' })
    expect(directDraftAnon).toEqual({ data: [], total: 0, limit: 20, offset: 0 })

    const directDraftCross = await listArticles({
      status: 'draft',
      authorId: 'alice',
      viewerId: 'bob',
    })
    expect(directDraftCross).toEqual({ data: [], total: 0, limit: 20, offset: 0 })

    const directAllAnon = await listArticles({ status: 'all' })
    expect(directAllAnon.total).toBe(2)
    expect(directAllAnon.data.every((a) => a.status === 'published')).toBe(true)

    const directAllCross = await listArticles({
      status: 'all',
      authorId: 'alice',
      viewerId: 'bob',
    })
    expect(directAllCross.total).toBe(1)
    expect(directAllCross.data.map((a) => a.slug)).toEqual([alicePubRec.slug])

    // Registered article resource access policy + slug-to-UUID resolver for comment authorization.
    expect(await resolveArticleResourceId({ resourceId: alicePubRec.slug })).toBe(alicePubRec.id)
    expect(await resolveArticleResourceId({ resourceId: aliceDraftRec.slug })).toBe(
      aliceDraftRec.id,
    )
    expect(
      await checkArticleResourceAccess({
        resourceId: aliceDraftRec.slug,
        action: 'create',
        viewerId: 'alice',
      }),
    ).toBe(false)
    expect(
      await checkArticleResourceAccess({
        resourceId: aliceDraftRec.slug,
        action: 'read',
        viewerId: 'bob',
      }),
    ).toBe(false)
    expect(
      await checkArticleResourceAccess({
        resourceId: aliceDraftRec.slug,
        action: 'read',
        viewerId: 'alice',
      }),
    ).toBe(true)
    expect(
      await checkArticleResourceAccess({
        resourceId: alicePubRec.slug,
        action: 'create',
        viewerId: 'bob',
      }),
    ).toBe(true)
    expect(
      await checkArticleResourceAccess({
        resourceId: alicePubRec.slug,
        action: 'moderate',
        viewerId: 'alice',
      }),
    ).toBe(true)
    expect(
      await checkArticleResourceAccess({
        resourceId: alicePubRec.slug,
        action: 'moderate',
        viewerId: 'bob',
      }),
    ).toBe(false)
  })

  it('runs cleanly on a standalone database without follows or reactions tables by default (M6)', async () => {
    const soloDir = mkdtempSync(join(tmpdir(), 'article-router-solo-'))
    const soloMigrations = join(soloDir, 'migrations')
    mkdirSync(soloMigrations)
    const setup = new URL('../__setup__/', import.meta.url)
    readdirSync(setup)
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .forEach((file, index) => {
        copyFileSync(new URL(file, setup), join(soloMigrations, `${index + 1}-${file}`))
      })
    const soloDb = join(soloDir, 'solo.db')
    const savedPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = soloDb
    let soloPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(soloMigrations)()
      soloPool = createPool({ path: soloDb })
      setPool(soloPool)
      setStore(createStore(soloPool))

      const mounted = await mountRouter(createArticleRouter())
      cleanups.push(mounted.close)

      const created = await mounted.call('/articles', 'POST', 'alice', {
        title: 'Solo Article',
        body: 'Works without optional tables',
        tagList: ['solo'],
      })
      expect(created.status).toBe(201)
      expect((await mounted.call('/articles/feed', 'GET', 'alice')).status).toBe(404)
      expect((await mounted.call('/articles/solo-article/favorite', 'POST', 'alice')).status).toBe(
        404,
      )
      expect((await mounted.call('/articles/tags')).body).toEqual([{ tag: 'solo', count: 1 }])

      // Explicitly enabling optional features on a DB lacking follows/reactions tables
      // surfaces 503 featureUnavailable instead of a silent empty feed or unhandled 500,
      // and verifyArticleFeatureAvailability fails fast at async startup.
      await expect(verifyArticleFeatureAvailability({ follows: true })).rejects.toBeInstanceOf(
        ArticleFeatureUnavailableError,
      )
      await expect(verifyArticleFeatureAvailability({ reactions: true })).rejects.toBeInstanceOf(
        ArticleFeatureUnavailableError,
      )
      expect(() =>
        assertArticleFeaturePackage('follows', () => {
          throw new Error('Cannot find package')
        }),
      ).toThrow(ArticleFeatureUnavailableError)
      expect(() =>
        assertArticleFeaturePackage('reactions', () => {
          throw new Error('Cannot find package')
        }),
      ).toThrow(ArticleFeatureUnavailableError)

      const enabledOnSolo = await mountRouter(
        createArticleRouter({ enableFeed: true, enableFavorites: true }),
      )
      cleanups.push(enabledOnSolo.close)

      const missingFeed = await enabledOnSolo.call('/articles/feed', 'GET', 'alice')
      expect(missingFeed.status).toBe(503)
      expect(missingFeed.body).toMatchObject({ errorKey: 'article.error.featureUnavailable' })

      const missingFavFilter = await enabledOnSolo.call('/articles?favoritedBy=alice')
      expect(missingFavFilter.status).toBe(503)
      expect(missingFavFilter.body).toMatchObject({ errorKey: 'article.error.featureUnavailable' })

      const missingFavMutation = await enabledOnSolo.call(
        '/articles/solo-article/favorite',
        'POST',
        'alice',
      )
      expect(missingFavMutation.status).toBe(503)
      expect(missingFavMutation.body).toMatchObject({
        errorKey: 'article.error.featureUnavailable',
      })

      // Portable handlers (createArticleHandlers and default named handlers) also return
      // HTTP 503 for feed, favoritedBy filtering, and favorite/unfavorite when optional
      // tables are missing (M6).
      const callPortable = async (
        handler: (req: never, res: never) => Promise<void>,
        params: Record<string, string> = {},
        query: Record<string, string> = {},
      ) => {
        const state = {
          statusCode: 200,
          body: undefined as unknown,
          locals: { session: { userId: 'alice' } },
          status(code: number) {
            state.statusCode = code
            return state
          },
          json(body: unknown) {
            state.body = body
            return state
          },
          end() {
            return state
          },
          set() {
            return state
          },
        }
        await handler({ params, query, body: {}, headers: {} } as never, state as never)
        return state
      }

      const portableMap = portableHandlers.createArticleHandlers()
      const portableListOk = await callPortable(portableMap.list)
      expect(portableListOk.statusCode).toBe(200)

      const portableListFav = await callPortable(portableMap.list, {}, { favoritedBy: 'alice' })
      expect(portableListFav.statusCode).toBe(503)
      expect(portableListFav.body).toMatchObject({ errorKey: 'article.error.featureUnavailable' })

      const portableFeed = await callPortable(portableMap.feed)
      expect(portableFeed.statusCode).toBe(503)
      expect(portableFeed.body).toMatchObject({ errorKey: 'article.error.featureUnavailable' })

      const portableFav = await callPortable(portableMap.favorite, { slug: 'solo-article' })
      expect(portableFav.statusCode).toBe(503)
      expect(portableFav.body).toMatchObject({ errorKey: 'article.error.featureUnavailable' })

      const portableUnfav = await callPortable(portableHandlers.unfavorite, {
        slug: 'solo-article',
      })
      expect(portableUnfav.statusCode).toBe(503)
      expect(portableUnfav.body).toMatchObject({ errorKey: 'article.error.featureUnavailable' })

      expect((await mounted.call('/articles/solo-article', 'DELETE', 'alice')).status).toBe(204)
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (savedPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = savedPath
      if (soloPool) await soloPool.end()
      rmSync(soloDir, { recursive: true, force: true })
    }
  })
})
