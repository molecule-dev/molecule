/**
 * Articles and blog posts for molecule.dev: unique slugs, draft/publish status
 * (`status: 'draft' | 'published'`, `publishedAt`), search (`?q=`), tags, optional
 * favorites (`@molecule/api-resource-reaction`), and followed-author feeds
 * (`@molecule/api-resource-follow`).
 *
 * **Tables owned: `articles` and `article_tags`** (`article_tags.articleId` =
 * `articles.id`, `ON DELETE CASCADE`, ordered by `article_tags.position`; setup
 * SQL ships in `src/__setup__/`). Runs standalone without follow or reaction packages.
 *
 * **First-Read Import & Behavior Table:**
 *
 * | Area | Exact Exports / Contract |
 * | --- | --- |
 * | `/express` router | `@molecule/api-resource-article/express`: `createArticleRouter`, `CreateArticleRouterOptions` (`.follows()`, `.reactions()`, `metadataSchema`, `beforeSlugRoutes`, `enableFeed`/`enableFavorites` default `false`). |
 * | Root exports | `@molecule/api-resource-article`: `registerArticleResourceAccess`, `getArticleBySlug`, `allTags`, `createArticle`, `updateArticle`, `deleteArticle`, `listArticles`, `createArticleHandlers`, `ARTICLE_LIMITS`. |
 * | Envelopes | Lists/feed return `PaginatedArticles` (`{ data: Article[], total, limit, offset }`, `PaginatedResponse<Article>` shape). `GET /articles/tags` and `allTags()` return bare `TagCount[]` (not `{ data }`). |
 * | Defaults & access | `status` defaults `'published'`. Drafts are author-only (`404` non-author). HTTP `status=draft\|all` scopes to viewer's own articles (incl. own published on `all`; `401`/`403` cross-author; `listArticles()` never throws). Published edits/deletes: `403`. |
 * | `preserveSlug` | Router `PUT /articles/:slug` defaults `'published'` (keeps published slugs, re-slugs drafts). Direct `updateArticle()` re-slugs unless `preserveSlug` is `true` or `'published'`. Reserves `'feed'`, `'tags'`. |
 * | Limits & metadata | `ARTICLE_LIMITS`: `titleMax` `300`, `descriptionMax` `1_000`, `bodyMax` `200_000`, `tagMaxLength` `50`, `tagMaxCount` `20`, `metadataMaxBytes` `16_384` (see `Validation Limits`). Router omits `metadata` by default. |
 *
 * **Custom envelopes (`createArticleHandlers`):** adapt wire shapes (`res.locals.session.userId`):
 *
 * ```typescript
 * import { createArticleHandlers, listArticles, type ListArticlesOptions } from '@molecule/api-resource-article'
 *
 * export const requestHandlerMap = createArticleHandlers({
 *   mapRequest: (req) => ({ body: req.body?.entry }),
 *   mapResponse: (result) => result.statusCode >= 400 || result.statusCode === 204
 *     ? result
 *     : { ...result, body: { entry: result.body } },
 * })
 *
 * export async function listEntryPreviews(filters: ListArticlesOptions) {
 *   const { data, total } = await listArticles(filters)
 *   return {
 *     entries: data.map(({ id, slug, title, favorited }) => ({ id, slug, title, favorited })),
 *     entriesCount: total,
 *   }
 * }
 * ```
 *
 * ## HTTP Routes & Query Parameters
 *
 * Mounted by `createArticleRouter(options?)` (`@molecule/api-resource-article/express`) and declared in `routes`:
 *
 * - `POST /articles` (auth): body `{ title, body, description?, tagList?, status?: 'draft' | 'published', metadata? }` (`metadata` requires `metadataSchema` on the router). Responds `201` with `Article`.
 * - `GET /articles` (public; auth for `status=draft|all`): `?q=` (case-insensitive search on title, description, body, tags), `?tag=`, `?authorId=` (legacy `?author=`), `?favoritedBy=` (when enabled), `?status=draft|published|all` (default `published`; HTTP `status=draft` and `status=all` require auth `401`, forbid cross-author `authorId` `403`, and scope strictly to the viewer's own articles so `status=all` returns only the viewer's drafts and published articles, excluding other authors), `?limit=` (default `20`, max `100`), `?offset=` (default `0`). Returns `200` `{ data: Article[], total, limit, offset }`.
 * - `GET /articles/feed` (auth, opt-in via `enableFeed: true` or `createArticleRouter.follows()`): `?limit=`, `?offset=`. Returns `200` `{ data: Article[], total, limit, offset }`.
 * - `GET /articles/tags` (public, before `:slug`): optional `?limit=` (omitted -> `allTags()`, supplied -> `popularTags(limit)`). Returns `200` `Array<{ tag: string, count: number }>`.
 * - `GET /articles/:slug` (public for published; author-only for drafts, `404` otherwise): returns `200` `Article`.
 * - `PUT /articles/:slug` (auth, author-only): `{ title?, description?, body?, tagList?, status?, preserveSlug?: boolean | 'published', metadata? }`. Returns `200` `Article` (`403` non-author published, `404` missing/draft).
 * - `DELETE /articles/:slug` (auth, author-only): returns `204` empty (`403` non-author published, `404` missing/draft).
 * - `POST` / `DELETE /articles/:slug/favorite` (auth, opt-in via `enableFavorites: true` or `createArticleRouter.reactions()`): idempotent toggle; returns `200` `Article`.
 *
 * `Article`: `{ id, slug, title, description, body, tagList, authorId, author?, status, publishedAt, metadata?, createdAt, updatedAt, favoritesCount, favorited }`.
 *
 * | Status | When returned |
 * | --- | --- |
 * | `400` | Validation failure on `POST`/`PUT` (`ARTICLE_LIMITS` / Zod, incl. `metadata`), or invalid `?status=` (not `'draft' \| 'published' \| 'all'`). |
 * | `401` | Unauthenticated `POST`/`PUT`/`DELETE`, `/articles/feed`, favorite toggle, or `GET /articles?status=draft\|all` (`listArticles()` never returns `401`/`403`). |
 * | `403` | Signed-in non-author `PUT`/`DELETE` on published article, or cross-author `GET /articles?status=draft\|all`. |
 * | `404` | Missing `:slug` or non-author `GET`/`PUT`/`DELETE`/favorite on a draft (no draft-slug oracle). |
 * | `503` | Enabled opt-in follow or reaction backing table absent (`article.error.featureUnavailable`). |
 *
 * ## Compact Contract
 *
 * - **`Article` fields:** `tagList: string[]` trimmed, exact-deduplicated, case-preserved in submission order (HTTP schemas reject blanks and cap `20` x `50`; direct service strips blanks without caps); `status: 'draft' | 'published'` (default `'published'`); `publishedAt: string | null` (`null` in draft); `author?: ArticleAuthor | null`; `favoritesCount: number`; `favorited: boolean` (`false` signed out).
 * - **`preserveSlug`:** `boolean | 'published'`. Router `PUT` defaults `'published'` (keeps published slugs stable, re-slugs drafts); direct `updateArticle()` re-slugs unless `true` or `'published'`.
 * - **Envelopes (`PaginatedArticles`):** `GET /articles`, `/articles/feed`, `listArticles()`, `getFeed()` return `{ data: Article[], total, limit, offset }` (default `20`, max `100`, newest first). `GET /articles/tags` returns bare `TagCount[]`.
 * - **Draft privacy & `status=all` viewer scope:** Drafts are author-only (`404` non-author single read/write/delete; excluded from tags/feed/favorites/comments). HTTP `status=draft` and `status=all` require auth (`401`/`403` cross-author) and scope strictly to the viewer's own articles (`status=all` returns only the viewer's drafts and own published articles). Published writes by non-authors return `403`.
 *
 * ## Validation Limits
 *
 * Exact bounds exported as `ARTICLE_LIMITS` (enforced by `createArticleSchema`, `updateArticleSchema`, and `articleMetadataSchema` from `@molecule/api-resource-article`):
 *
 * | Constant | Value | Rule |
 * | --- | --- | --- |
 * | `ARTICLE_LIMITS.titleMax` | `300` | Trimmed string, min length `1`, max `300`. |
 * | `ARTICLE_LIMITS.descriptionMax` | `1_000` | Optional string, max `1_000`. |
 * | `ARTICLE_LIMITS.bodyMax` | `200_000` | Trimmed string, min length `1`, max `200_000`. |
 * | `ARTICLE_LIMITS.tagMaxLength` | `50` | Each tag trimmed, min `1`, max `50`; case-preserved, exact-deduplicated. |
 * | `ARTICLE_LIMITS.tagMaxCount` | `20` | Max `20` tags on HTTP schemas (rejects blanks); direct service strips blanks without count/length caps. |
 * | `ARTICLE_LIMITS.metadataMaxBytes` | `16_384` | Plain JSON-compatible object, max `16_384` serialized UTF-8 bytes; omitted by router unless `metadataSchema` is configured. |
 *
 * Related validation exports: `MAX_ARTICLES_PAGE` (`100`; default `limit: 20`, `offset: 0`), `RESERVED_ARTICLE_SLUGS` (`'feed'`, `'tags'`), `articleStatusSchema` (`'draft' | 'published'`), and `articleStatusFilterSchema` (`'draft' | 'published' | 'all'`).
 *
 * @module
 * @example
 * ```typescript
 * import { createArticleRouter } from '@molecule/api-resource-article/express'
 *
 * // Mounts POST/GET /articles, GET /articles/tags, and GET/PUT/DELETE /articles/:slug.
 * // Defaults: preserveSlug: 'published', rateLimit: true, registerAccessPolicy: true,
 * // metadata omitted unless metadataSchema is provided, feed/favorites opt-in.
 * const router = createArticleRouter({ enableFeed: false, enableFavorites: false })
 * export default router
 * ```
 *
 * @example
 * ```typescript
 * // Optional metadata allowlist and custom static /articles/* route before :slug:
 * import { z } from 'zod'
 * import { createArticleRouter } from '@molecule/api-resource-article/express'
 *
 * const router = createArticleRouter({
 *   metadataSchema: z
 *     .object({
 *       coverImage: z.string().url().optional(),
 *       subtitle: z.string().max(300).optional(),
 *     })
 *     .strict(),
 *   beforeSlugRoutes: (r) => {
 *     r.get('/articles/featured', (_req, res) => res.json({ data: [] }))
 *   },
 * })
 * export default router
 * ```
 *
 * @example
 * ```typescript
 * import { randomUUID } from 'node:crypto'
 * import { createArticle, listArticles } from '@molecule/api-resource-article'
 *
 * // Direct service usage (validation, slugs, tags, search indexing, and storage):
 * await createArticle(randomUUID(), {
 *   title: 'Release Notes',
 *   body: 'Article markdown body.',
 *   tagList: ['updates'],
 * })
 * await listArticles({ tag: 'updates', status: 'published', limit: 20 })
 * ```
 *
 * @example
 * ```typescript
 * // Configure a publishing API's envelopes without rewriting its operations:
 * import { createArticleHandlers } from '@molecule/api-resource-article'
 *
 * const publishing = createArticleHandlers({
 *   mapRequest: (req) => ({ body: req.body?.entry }),
 *   mapResponse: async (result) => {
 *     // Preserve validation, authorization, missing rows and empty deletes.
 *     if (result.statusCode >= 400 || result.statusCode === 204) return result
 *     // The app owns its projection. A list can batch-load author profiles here.
 *     return { ...result, body: { entry: result.body } }
 *   },
 * })
 * router.post('/entries', publishing.create) // authenticated session remains required
 * router.get('/entries/:slug', publishing.read)
 *
 * // mapRequest can also resolve an external filter name to a user id in req.query.
 * // If a lookup finds nothing, return { response: { statusCode, body } } with
 * // this API's empty-page response before querying. Never drop the filter.
 * // Keep extra domain validation in route middleware before these handlers.
 * // For a different domain model or custom workflow, call createArticle/listArticles
 * // from a local route instead. The default requestHandlerMap never adopts these mappings.
 * ```
 *
 * @example
 * ```typescript
 * // Returning every tag in use (for example from a custom `GET /api/tags` route):
 * // use `allTags()`, not `popularTags()` (whose default is the top 20):
 * import { allTags, findArticleRow } from '@molecule/api-resource-article'
 *
 * router.get('/api/tags', async (_req, res) => {
 *   res.json({ tags: (await allTags()).map((tag) => tag.tag) })
 * })
 * const row = await findArticleRow('release-notes')
 * console.log(row?.id)
 * ```
 *
 * @remarks
 * ### Operation Map
 *
 * Use these exact server-side exports (there are no `getArticle`, `findArticleBySlug`,
 * `initializeSearch`, `ArticleRouterOptions`, or `registerArticleAccessPolicy` exports in this package):
 *
 * | Layer / Task | Import Path | Exact Exports & Key Types |
 * | --- | --- | --- |
 * | Express HTTP router (server) | `@molecule/api-resource-article/express` | `createArticleRouter` (`CreateArticleRouterOptions`, `ArticleRouterFactory`), `createArticleFollowsRouter` (`createArticleRouter.follows`), `createArticleReactionsRouter` (`createArticleRouter.reactions`) |
 * | Portable HTTP handlers & route table (server) | `@molecule/api-resource-article` | `createArticleHandlers` (`ArticleHandlerOptions`, `ArticleRequestHandlerMap`), `requestHandlerMap`, `routes` |
 * | Direct backend service CRUD & queries (trusted server) | `@molecule/api-resource-article` | `createArticle` (`CreateArticleInput` -> `Article`), `getArticleBySlug`, `getArticleById`, `findArticleRow` (`ArticleRow`), `listArticles` (`ListArticlesOptions`, `ArticleListQuery` -> `PaginatedArticles`), `getFeed`, `updateArticle` (`UpdateArticleInput` -> `AuthorChange<Article>`), `deleteArticle` (`AuthorChange<true>`), `setFavorite`, `allTags`, `popularTags` (`TagCount`), `uniqueArticleSlug`, `hydrateArticles` |
 * | Validation schemas & limits (server) | `@molecule/api-resource-article` | `ARTICLE_LIMITS`, `MAX_ARTICLES_PAGE`, `RESERVED_ARTICLE_SLUGS`, `createArticleSchema`, `updateArticleSchema`, `articleMetadataSchema`, `articleStatusSchema`, `articleStatusFilterSchema` |
 * | Resource access policy & feature verification (server) | `@molecule/api-resource-article` | `registerArticleResourceAccess`, `checkArticleResourceAccess`, `resolveArticleResourceId`, `verifyArticleFeatureAvailability`, `ArticleFeatureUnavailableError` |
 * | Browser / frontend HTTP calls | App-local generated client (`app/src/resources/articles.ts`) | Generated hooks/functions (`useArticles`, `useArticle`, `createArticle`, `updateArticle`, `deleteArticle`) created by `mlcl resources`; never import this `@molecule/api-*` package in browser code |
 *
 * Search indexing (`?q=` in `listArticles`) uses any bonded `@molecule/api-search`
 * provider automatically (with database `ilike` fallback when unbonded); there is
 * no separate `initializeSearch` function to call.
 *
 * ### Behavioral Guarantees
 *
 * - **Express router & options (`@molecule/api-resource-article/express`):** import `createArticleRouter` (and standalone `createArticleRouter.follows()`/`createArticleRouter.reactions()`) from `/express`. Options: `metadataSchema` (omits client `metadata` by default; enforces plain JSON + 16 KB UTF-8 cap when provided), `createSchema`/`updateSchema`, `preserveSlug` (`'published'`), `enableFeed` (`false`), `enableFavorites` (`false`), `enableFavoritesFilter` (defaults to `enableFavorites`), `rateLimit` (`true`), `registerAccessPolicy` (`true`), and `beforeSlugRoutes(router)` before `/articles/:slug`.
 * - **HTTP routes & query params:** `GET /articles` accepts `?q=` (case-insensitive search across title, description, body, tags), `?tag=` (exact case-preserved), `?authorId=` (legacy `?author=`), `?favoritedBy=` (when enabled), `?status=draft|published|all` (default `'published'`), `?limit=` (default `20`, max `100`), and `?offset=` (default `0`). `GET /articles/tags` is mounted before `:slug` and accepts optional `?limit=` (omitted returns `allTags()`, supplied caps via `popularTags(limit)`).
 * - **Exact response envelopes:** `GET /articles` and `GET /articles/feed` return `{ data: Article[], total, limit, offset }` newest first. `GET /articles/tags` returns a BARE JSON array `Array<{ tag: string, count: number }>` (not `{ data }`), excluding drafts. `POST /articles` returns `201` `Article`, `GET`/`PUT /articles/:slug` and favorite toggles return `200` `Article`, and `DELETE /articles/:slug` returns `204` empty.
 * - **Access policy, draft privacy & HTTP statuses:** writes, `GET /articles/feed`, and `GET /articles?status=draft|all` require `res.locals.session.userId` (`401` if absent); author is the session user. Drafts are author-only (`404` non-author single read/write/delete). HTTP `status=draft|all` scopes strictly to the viewer's own articles (`status=all` returns the viewer's drafts + published, excluding other authors; `403` cross-author, `400` invalid, `503` missing opt-in tables; direct `listArticles()` never throws). Router/handlers register access + slug resolution by default; service users call `registerArticleResourceAccess()`.
 * - **Slug identity & `preserveSlug`:** articles have immutable UUID `id`s and unique `slug`s from `uniqueArticleSlug(title, excludeId?)` (`RESERVED_ARTICLE_SLUGS` reserves `'feed'` and `'tags'`; empty fallback `'article'`). HTTP `PUT /articles/:slug` defaults `preserveSlug: 'published'` (keeps published slugs stable on title edits, re-slugs drafts); direct `updateArticle()` re-slugs unless `preserveSlug` is `true` or `'published'`.
 * - **Metadata restrictions & `ARTICLE_LIMITS`:** `createArticleRouter()` strips client `metadata` at the HTTP boundary unless `metadataSchema` is configured (enforcing plain JSON within `metadataMaxBytes: 16_384` UTF-8 bytes). Exact limits: `titleMax: 300`, `descriptionMax: 1_000`, `bodyMax: 200_000`, `tagMaxLength: 50`, `tagMaxCount: 20`, `metadataMaxBytes: 16_384`.
 * - **Tables, built-in tags & timestamps:** owns `articles` and `article_tags` (`article_tags.articleId` = `articles.id`, `ON DELETE CASCADE`, ordered by `position`; setup SQL in `src/__setup__/` replays automatically). Built-in tags mean blogs do not need `@molecule/api-resource-tag` unless cross-resource tagging is required; tags stay case-preserved and exact-deduplicated in submission order. `createArticle`/`updateArticle` stamp strictly increasing `createdAt`/`updatedAt`; optional follow/reaction tables activate automatically and fail fast via `verifyArticleFeatureAvailability()`.
 *
 * ### Additional Usage Notes
 *
 * - Use `createArticleHandlers({ mapRequest, mapResponse })` for distinct wire projections; return `{ response: { statusCode: 200, body: { data: [], total: 0, limit, offset } } }` from `mapRequest` when an external handle cannot be resolved.
 * - Need only a lookup in a custom route? Call `findArticleRow(slug)` (`ArticleRow | null`) or `getArticleBySlug(slug, viewerId?)` (`Article | null`); use `uniqueSlugInTable` from `@molecule/api-slug` for other tables.
 * - Article bodies are stored as given; render markdown with `@molecule/app-markdown` + a sanitized provider on the client. For integer comment IDs, use `createNumberedComment` / `getCommentByNumber` in `@molecule/api-resource-comment`.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks,
 * adapt each item to this app's actual screens/flows, and check every box off one
 * by one; a box you can't check is an integration bug to fix, not a skip):
 * - [ ] Publishing an article opens its page at the slug the API returned,
 *   and it shows first in the global list.
 * - [ ] Two articles with the same title get different slugs and both open.
 * - [ ] Filtering by a tag shows only articles with that tag.
 * - [ ] Favoriting increments the count, survives a reload, and unfavoriting
 *   brings it back; a signed-out visitor sees the count but no "favorited".
 * - [ ] The feed shows only articles by followed authors, and an empty feed
 *   shows a readable empty state.
 * - [ ] Only the author sees edit/delete; another user's direct attempt is refused.
 * - [ ] Deleting removes the article from every list after reload.
 */

export * from './authorizers/index.js'
export * from './browser-guard.js'
export * from './handlers/index.js'
export * from './requestHandlerMap.js'
export * from './routes.js'
export * from './service.js'
export * from './types.js'
export * from './validation.js'
