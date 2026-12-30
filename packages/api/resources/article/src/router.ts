/**
 * Configurable Express router factory for `@molecule/api-resource-article`.
 *
 * Encapsulates validation, rate limiting, draft privacy, authorship checks,
 * cascade deletes, reserved-slug static route ordering, and optional metadata
 * allowlisting behind a single factory call.
 *
 * @module
 */

import { type RequestHandler, type Response, Router } from 'express'
import { z } from 'zod'

import { hasStore } from '@molecule/api-database'
import { logger } from '@molecule/api-logger'
import {
  getUserId,
  queryLimit,
  queryOffset,
  queryString,
  rateLimitResourceRoute,
  sendError,
  sendForbidden,
  sendNotFound,
  sendServerError,
  sendUnauthorized,
  sendValidationError,
} from '@molecule/api-resource'

import {
  allTags,
  ArticleFeatureUnavailableError,
  assertArticleFeaturePackage,
  createArticle,
  deleteArticle,
  getArticleBySlug,
  getFeed,
  listArticles,
  popularTags,
  registerArticleResourceAccess,
  setFavorite,
  updateArticle,
  verifyArticleFeatureAvailability,
} from './service.js'
import type { CreateArticleInput, UpdateArticleInput } from './types.js'
import {
  articleStatusFilterSchema,
  createArticleSchema,
  isJsonMetadataRecord,
  isWithinMetadataByteLimit,
  updateArticleSchema,
} from './validation.js'

/**
 * Configuration options for {@link createArticleRouter}.
 */
export interface CreateArticleRouterOptions {
  /**
   * Register the article resource access policy for polymorphic comment and reaction routes
   * (drafts readable only by their author; commenting on drafts blocked until published).
   * Defaults to `true`.
   */
  registerAccessPolicy?: boolean
  /**
   * Optional Zod schema allowlisting client-supplied `metadata` fields on `POST /articles`
   * and `PUT /articles/:slug`. When omitted, unconstrained `metadata` is omitted at the
   * public HTTP boundary. When provided, `createArticleSchema` and `updateArticleSchema` are
   * extended with `{ metadata: metadataSchema.optional() }` while still enforcing a plain JSON
   * object and the 16 KB serialized UTF-8 ceiling (`ARTICLE_LIMITS.metadataMaxBytes`).
   */
  metadataSchema?: z.ZodType
  /**
   * Optional full Zod schema override for `POST /articles` request bodies.
   * Takes precedence over `metadataSchema` for creates.
   */
  createSchema?: z.ZodType
  /**
   * Optional full Zod schema override for `PUT /articles/:slug` request bodies.
   * Takes precedence over `metadataSchema` for updates.
   */
  updateSchema?: z.ZodType
  /**
   * Default `preserveSlug` policy applied on `PUT /articles/:slug` when the request body
   * does not explicitly specify `preserveSlug`. Defaults to `'published'` (keeps published
   * permalinks stable while still re-slugging unpublished drafts).
   */
  preserveSlug?: boolean | 'published'
  /**
   * Mount `GET /articles/feed` (registered before `/articles/:slug`). Requires
   * `@molecule/api-resource-follow` tables; opt in explicitly by passing `true`.
   * Defaults to `false`.
   */
  enableFeed?: boolean
  /**
   * Mount `POST /articles/:slug/favorite` and `DELETE /articles/:slug/favorite`, and allow
   * `?favoritedBy=` query filtering on `GET /articles`. Requires `@molecule/api-resource-reaction`;
   * opt in explicitly by passing `true`. Defaults to `false`.
   */
  enableFavorites?: boolean
  /**
   * Allow `?favoritedBy=` query filtering on `GET /articles` independently of mounting the
   * favorite mutation routes (for scaffolds that mount `reactionsRouter` separately).
   * Defaults to the value of `enableFavorites` (`false`).
   */
  enableFavoritesFilter?: boolean
  /**
   * Optional hook invoked before `/articles/:slug` routes are registered, allowing callers to
   * mount custom static `/articles/*` routes (such as `GET /articles/featured`) without them
   * being shadowed by the `:slug` parameter route.
   */
  beforeSlugRoutes?: (router: Router) => void
  /**
   * Write-route rate limiting for `POST`, `PUT`, and `DELETE` routes.
   * - `true` (default): applies `rateLimitResourceRoute('article:write', getUserId)`.
   * - `false`: disables built-in route rate limiting.
   * - `RequestHandler`: applies the provided Express middleware.
   */
  rateLimit?: boolean | RequestHandler
}

/**
 * Callable router factory for articles, with `.follows()` and `.reactions()` sub-router
 * factories for optional feature mounting.
 */
export interface ArticleRouterFactory {
  (options?: CreateArticleRouterOptions): Router
  /** Creates the followed-authors feed router (`GET /articles/feed`). */
  follows: () => Router
  /** Creates the favorite/unfavorite router (`POST` and `DELETE /articles/:slug/favorite`). */
  reactions: (options?: Pick<CreateArticleRouterOptions, 'rateLimit'>) => Router
}

/** Wraps a caller-supplied metadata schema with plain JSON-object and 16 KB UTF-8 ceiling checks. */
function withMetadataBounds(schema: z.ZodType): z.ZodType<Record<string, unknown> | undefined> {
  return schema
    .refine((value) => value === undefined || isJsonMetadataRecord(value), {
      message: 'metadata must be a plain JSON-compatible object',
    })
    .refine((value) => value === undefined || isWithinMetadataByteLimit(value), {
      message: 'metadata must be at most 16 KB serialized',
    }) as z.ZodType<Record<string, unknown> | undefined>
}

type ParseBodyOutcome =
  | { kind: 'ok'; data: unknown }
  | { kind: 'validation'; issues: Array<{ path: PropertyKey[]; message: string }> }
  | { kind: 'error'; error: unknown }

/** Parses a request body with `safeParseAsync`, catching both sync throws and async rejections cleanly. */
async function safeParseBody(schema: z.ZodType, body: unknown): Promise<ParseBodyOutcome> {
  try {
    const result = await schema.safeParseAsync(body)
    if (!result.success) {
      return {
        kind: 'validation',
        issues: result.error.issues.map((issue) => ({
          path: [...issue.path],
          message: issue.message,
        })),
      }
    }
    const data: unknown = result.data
    if (
      typeof data === 'object' &&
      data !== null &&
      'metadata' in data &&
      (data as { metadata?: unknown }).metadata !== undefined
    ) {
      const metadata = (data as { metadata?: unknown }).metadata
      if (!isJsonMetadataRecord(metadata)) {
        return {
          kind: 'validation',
          issues: [
            { path: ['metadata'], message: 'metadata must be a plain JSON-compatible object' },
          ],
        }
      }
      if (!isWithinMetadataByteLimit(metadata)) {
        return {
          kind: 'validation',
          issues: [{ path: ['metadata'], message: 'metadata must be at most 16 KB serialized' }],
        }
      }
    }
    return { kind: 'ok', data }
  } catch (error) {
    return { kind: 'error', error }
  }
}

/** Resolves the write-route rate-limiting middleware list from router options. */
function resolveWriteRateLimit(rateLimit: boolean | RequestHandler | undefined): RequestHandler[] {
  if (rateLimit === false) return []
  if (typeof rateLimit === 'function') return [rateLimit]
  return [rateLimitResourceRoute('article:write', getUserId)]
}

/** Registers `GET /articles/feed` on the target router. */
function mountFeedRoute(router: Router): void {
  router.get('/articles/feed', async (req, res): Promise<void> => {
    const userId = getUserId(res)
    if (!userId) return sendUnauthorized(res)
    try {
      const page = await getFeed(userId, {
        limit: queryLimit(req.query.limit),
        offset: queryOffset(req.query.offset),
        requireStorage: true,
      })
      res.json(page)
    } catch (error) {
      if (error instanceof ArticleFeatureUnavailableError) {
        return sendError(res, error.statusCode, error.errorKey, error.message)
      }
      sendServerError(res, 'article.error.feedFailed', 'Failed to load the feed', error)
    }
  })
}

/** Registers `POST` and `DELETE /articles/:slug/favorite` on the target router. */
function mountFavoriteRoutes(router: Router, writeRateLimit: readonly RequestHandler[]): void {
  const changeFavorite = async (slug: string, res: Response, on: boolean): Promise<void> => {
    const userId = getUserId(res)
    if (!userId) return sendUnauthorized(res)
    try {
      const article = await setFavorite(slug, userId, on)
      if (!article) return sendNotFound(res, 'article.error.notFound', 'Article not found')
      res.json(article)
    } catch (error) {
      if (error instanceof ArticleFeatureUnavailableError) {
        return sendError(res, error.statusCode, error.errorKey, error.message)
      }
      sendServerError(res, 'article.error.favoriteFailed', 'Failed to update the favorite', error)
    }
  }
  router.post('/articles/:slug/favorite', ...writeRateLimit, async (req, res): Promise<void> => {
    const slug = queryString(req.params.slug)
    if (!slug) return sendNotFound(res, 'article.error.notFound', 'Article not found')
    await changeFavorite(slug, res, true)
  })
  router.delete('/articles/:slug/favorite', ...writeRateLimit, async (req, res): Promise<void> => {
    const slug = queryString(req.params.slug)
    if (!slug) return sendNotFound(res, 'article.error.notFound', 'Article not found')
    await changeFavorite(slug, res, false)
  })
}

/** Runs a non-throwing startup probe for enabled optional feature tables when a store is already bonded. */
function probeStartupFeatures(features: { follows?: boolean; reactions?: boolean }): void {
  if (!hasStore()) return
  if (!features.follows && !features.reactions) return
  void verifyArticleFeatureAvailability(features).catch((error: unknown) => {
    logger.warn('Optional article feature storage is not ready at router startup', {
      features,
      error,
    })
  })
}

/**
 * Creates a standalone Express router serving the followed-authors feed (`GET /articles/feed`).
 *
 * Validates that `@molecule/api-resource-follow` is installed at creation time and probes
 * backing storage when a DataStore is already bonded.
 * Mount before the main article router so `/articles/feed` takes precedence over `/articles/:slug`.
 *
 * @returns An Express router serving `GET /articles/feed`.
 */
export function createArticleFollowsRouter(): Router {
  assertArticleFeaturePackage('follows')
  probeStartupFeatures({ follows: true })
  const router: Router = Router()
  mountFeedRoute(router)
  return router
}

/**
 * Creates a standalone Express router serving article favorite toggles
 * (`POST /articles/:slug/favorite` and `DELETE /articles/:slug/favorite`).
 *
 * Validates that `@molecule/api-resource-reaction` is installed at creation time and probes
 * backing storage when a DataStore is already bonded.
 *
 * @param options - Optional rate-limit configuration.
 * @returns An Express router serving the favorite routes.
 */
export function createArticleReactionsRouter(
  options: Pick<CreateArticleRouterOptions, 'rateLimit'> = {},
): Router {
  assertArticleFeaturePackage('reactions')
  probeStartupFeatures({ reactions: true })
  const router: Router = Router()
  mountFavoriteRoutes(router, resolveWriteRateLimit(options.rateLimit))
  return router
}

/** Internal implementation of {@link createArticleRouter}. */
function buildArticleRouter(options: CreateArticleRouterOptions = {}): Router {
  if (options.registerAccessPolicy ?? true) {
    // Enforce article draft visibility on polymorphic comment and reaction routes:
    // drafts are readable only by their author, and posting comments on drafts is
    // blocked for everyone (including the author) until the article is published.
    registerArticleResourceAccess()
  }

  const router: Router = Router()
  const writeRateLimit = resolveWriteRateLimit(options.rateLimit)
  const defaultPreserveSlug = options.preserveSlug ?? 'published'
  const enableFeed = options.enableFeed ?? false
  const enableFavorites = options.enableFavorites ?? false
  const enableFavoritesFilter = options.enableFavoritesFilter ?? enableFavorites

  // Validate optional peer packages eagerly when optional features are explicitly enabled,
  // and probe backing storage tables if a DataStore is already bonded.
  if (enableFeed) {
    assertArticleFeaturePackage('follows')
  }
  if (enableFavorites || enableFavoritesFilter) {
    assertArticleFeaturePackage('reactions')
  }
  probeStartupFeatures({
    follows: enableFeed,
    reactions: enableFavorites || enableFavoritesFilter,
  })

  // Omit unconstrained client metadata at the public HTTP boundary by default;
  // callers pass `metadataSchema` to allowlist explicit metadata keys.
  const defaultCreateSchema = options.metadataSchema
    ? createArticleSchema.extend({
        metadata: withMetadataBounds(options.metadataSchema).optional(),
      })
    : createArticleSchema.omit({ metadata: true })
  const defaultUpdateSchema = options.metadataSchema
    ? updateArticleSchema.extend({
        metadata: withMetadataBounds(options.metadataSchema).optional(),
      })
    : updateArticleSchema.omit({ metadata: true })

  const createSchema = options.createSchema ?? defaultCreateSchema
  const updateSchema = options.updateSchema ?? defaultUpdateSchema

  router.post('/articles', ...writeRateLimit, async (req, res): Promise<void> => {
    const authorId = getUserId(res)
    if (!authorId) return sendUnauthorized(res)
    const input = await safeParseBody(createSchema, req.body)
    if (input.kind === 'validation') {
      return sendValidationError(res, 'article.error.validationFailed', input.issues)
    }
    if (input.kind === 'error') {
      return sendServerError(
        res,
        'article.error.invalidSchema',
        'Article validation schema threw an error',
        input.error,
      )
    }
    try {
      const article = await createArticle(authorId, input.data as CreateArticleInput)
      res.status(201).json(article)
    } catch (error) {
      if (error instanceof z.ZodError) {
        return sendValidationError(res, 'article.error.validationFailed', error.issues)
      }
      sendServerError(res, 'article.error.createFailed', 'Failed to create article', error)
    }
  })

  router.get('/articles', async (req, res): Promise<void> => {
    const rawStatus = queryString(req.query.status)
    let status: 'draft' | 'published' | 'all' | undefined
    if (rawStatus !== undefined) {
      const parsedStatus = articleStatusFilterSchema.safeParse(rawStatus)
      if (!parsedStatus.success) {
        return sendValidationError(res, 'article.error.validationFailed', parsedStatus.error.issues)
      }
      status = parsedStatus.data
    }
    const viewerId = getUserId(res)
    const requestedAuthorId = queryString(req.query.authorId) ?? queryString(req.query.author)
    // Drafts are private to their author: reject unauthenticated or cross-author
    // draft/all listing explicitly at the route boundary (listArticles enforces the same rule).
    if (status === 'draft' || status === 'all') {
      if (!viewerId) return sendUnauthorized(res)
      if (requestedAuthorId && requestedAuthorId !== viewerId) {
        return sendForbidden(
          res,
          'article.error.notAuthor',
          'Only the author can view draft articles',
        )
      }
    }
    const q = queryString(req.query.q)
    const favoritedBy = enableFavoritesFilter ? queryString(req.query.favoritedBy) : undefined
    try {
      const page = await listArticles({
        tag: queryString(req.query.tag),
        authorId:
          status === 'draft' || status === 'all' ? (viewerId ?? undefined) : requestedAuthorId,
        ...(favoritedBy !== undefined ? { favoritedBy, requireFavoritesStorage: true } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(q !== undefined ? { q } : {}),
        limit: queryLimit(req.query.limit),
        offset: queryOffset(req.query.offset),
        viewerId: viewerId ?? undefined,
      })
      res.json(page)
    } catch (error) {
      if (error instanceof ArticleFeatureUnavailableError) {
        return sendError(res, error.statusCode, error.errorKey, error.message)
      }
      sendServerError(res, 'article.error.listFailed', 'Failed to list articles', error)
    }
  })

  // Static routes registered before :slug; uniqueArticleSlug() reserves 'feed' and 'tags'
  // so no article slug can collide with these paths.
  if (enableFeed) {
    mountFeedRoute(router)
  }

  router.get('/articles/tags', async (req, res): Promise<void> => {
    try {
      const limit = queryLimit(req.query.limit)
      res.json(limit === undefined ? await allTags() : await popularTags(limit))
    } catch (error) {
      sendServerError(res, 'article.error.tagsFailed', 'Failed to list tags', error)
    }
  })

  if (options.beforeSlugRoutes) {
    options.beforeSlugRoutes(router)
  }

  router.get('/articles/:slug', async (req, res): Promise<void> => {
    const slug = queryString(req.params.slug)
    if (!slug) return sendNotFound(res, 'article.error.notFound', 'Article not found')
    try {
      const article = await getArticleBySlug(slug, getUserId(res) ?? undefined)
      if (!article) return sendNotFound(res, 'article.error.notFound', 'Article not found')
      res.json(article)
    } catch (error) {
      sendServerError(res, 'article.error.readFailed', 'Failed to load the article', error)
    }
  })

  router.put('/articles/:slug', ...writeRateLimit, async (req, res): Promise<void> => {
    const userId = getUserId(res)
    if (!userId) return sendUnauthorized(res)
    const slug = queryString(req.params.slug)
    if (!slug) return sendNotFound(res, 'article.error.notFound', 'Article not found')
    const input = await safeParseBody(updateSchema, req.body)
    if (input.kind === 'validation') {
      return sendValidationError(res, 'article.error.validationFailed', input.issues)
    }
    if (input.kind === 'error') {
      return sendServerError(
        res,
        'article.error.invalidSchema',
        'Article validation schema threw an error',
        input.error,
      )
    }
    try {
      const updateData = input.data as UpdateArticleInput
      // Keep published permalinks stable on title edits unless the caller explicitly opts out.
      const result = await updateArticle(slug, userId, {
        ...updateData,
        preserveSlug: updateData.preserveSlug ?? defaultPreserveSlug,
      })
      if (result.status === 'not_found') {
        return sendNotFound(res, 'article.error.notFound', 'Article not found')
      }
      if (result.status === 'forbidden') {
        return sendForbidden(
          res,
          'article.error.notAuthor',
          'Only the author can change this article',
        )
      }
      res.json(result.article)
    } catch (error) {
      if (error instanceof z.ZodError) {
        return sendValidationError(res, 'article.error.validationFailed', error.issues)
      }
      sendServerError(res, 'article.error.updateFailed', 'Failed to update article', error)
    }
  })

  router.delete('/articles/:slug', ...writeRateLimit, async (req, res): Promise<void> => {
    const userId = getUserId(res)
    if (!userId) return sendUnauthorized(res)
    const slug = queryString(req.params.slug)
    if (!slug) return sendNotFound(res, 'article.error.notFound', 'Article not found')
    try {
      // deleteArticle enforces authorship (404 on another user's draft, 403 on published)
      // and cascades article_tags, comments, and reactions before removing the row.
      const result = await deleteArticle(slug, userId)
      if (result.status === 'not_found') {
        return sendNotFound(res, 'article.error.notFound', 'Article not found')
      }
      if (result.status === 'forbidden') {
        return sendForbidden(
          res,
          'article.error.notAuthor',
          'Only the author can change this article',
        )
      }
      res.status(204).end()
    } catch (error) {
      sendServerError(res, 'article.error.deleteFailed', 'Failed to delete article', error)
    }
  })

  if (enableFavorites) {
    mountFavoriteRoutes(router, writeRateLimit)
  }

  return router
}

/**
 * Creates a complete, secure Express router for the article resource.
 *
 * Mounts `POST /articles`, `GET /articles`, `GET /articles/tags`,
 * `GET /articles/:slug`, `PUT /articles/:slug`, and `DELETE /articles/:slug` by default.
 * Opt in to `GET /articles/feed` with `enableFeed: true` (requires `@molecule/api-resource-follow`)
 * and `POST`/`DELETE /articles/:slug/favorite` plus `?favoritedBy=` with `enableFavorites: true`
 * (requires `@molecule/api-resource-reaction`). Use `beforeSlugRoutes` to mount custom static
 * `/articles/*` routes before `/articles/:slug`.
 *
 * Contract defaults:
 * - List endpoints (`GET /articles`, `GET /articles/feed`) return `{ data: Article[], total, limit, offset }`
 *   (`limit` default `20`, max `100`; `offset` default `0`). `GET /articles/tags` returns bare `TagCount[]`.
 * - `PUT /articles/:slug` defaults `preserveSlug` to `'published'` (keeps published slugs stable on title edits,
 *   re-slugs unpublished drafts).
 * - `registerAccessPolicy` defaults to `true`, registering the `'article'` access policy, slug-to-UUID
 *   resolver, and `'articles' -> 'article'` alias so drafts remain author-only (`404` to non-authors,
 *   commenting blocked on drafts, author moderation enabled).
 *
 * @param options - Optional router configuration (metadata allowlist, schemas, slug policy, features, custom route hook, rate limiting).
 * @returns The configured Express router.
 */
export const createArticleRouter: ArticleRouterFactory = Object.assign(buildArticleRouter, {
  follows: createArticleFollowsRouter,
  reactions: createArticleReactionsRouter,
})
