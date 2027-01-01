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
 * | Defaults & access | `status` defaults `'published'`. Drafts are author-only (`404` non-author; HTTP `status=draft\|all` returns `401`/`403`, direct `listArticles()` never throws). Published edits/deletes are author-only (`403`). |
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
 * - `GET /articles` (public; auth required for `status=draft|all`): query params `?q=` (case-insensitive search across title, description, body, tags), `?tag=`, `?authorId=` (or legacy alias `?author=`), `?favoritedBy=` (when `enableFavorites` / `enableFavoritesFilter` is enabled), `?status=draft|published|all` (default `published`; cross-author draft/all returns `403`, unauthenticated returns `401`), `?limit=` (default `20`, max `100`), `?offset=` (default `0`). Responds `200` with `{ data: Article[], total, limit, offset }`.
 * - `GET /articles/feed` (auth, opt-in via `enableFeed: true` or `createArticleRouter.follows()`): query params `?limit=`, `?offset=`. Responds `200` with `{ data: Article[], total, limit, offset }`.
 * - `GET /articles/tags` (public, mounted before `:slug`): optional `?limit=` (omitted returns all tags via `allTags()`; provided caps via `popularTags(limit)`). Responds `200` with `Array<{ tag: string, count: number }>`.
 * - `GET /articles/:slug` (public for published; author-only for drafts, `404` otherwise): responds `200` with `Article`.
 * - `PUT /articles/:slug` (auth, author-only): body `{ title?, description?, body?, tagList?, status?, preserveSlug?: boolean | 'published', metadata? }`. Responds `200` with `Article` (`403` non-author on published, `404` missing or non-author on draft).
 * - `DELETE /articles/:slug` (auth, author-only): responds `204` empty (`403` non-author on published, `404` missing or non-author on draft).
 * - `POST /articles/:slug/favorite` and `DELETE /articles/:slug/favorite` (auth, opt-in via `enableFavorites: true` or `createArticleRouter.reactions()`): idempotent toggle; responds `200` with updated `Article`.
 *
 * `Article` payload: `{ id, slug, title, description, body, tagList, authorId, author?, status, publishedAt, metadata?, createdAt, updatedAt, favoritesCount, favorited }`.
 *
 * | Status | When returned |
 * | --- | --- |
 * | `400` | Validation failure on `POST /articles` or `PUT /articles/:slug` (`ARTICLE_LIMITS` / Zod schema, including `metadata` when `metadataSchema` is configured), or invalid `?status=` parameter on `GET /articles` (must be `'draft' \| 'published' \| 'all'`). |
 * | `401` | Unauthenticated request on `POST /articles`, `PUT`/`DELETE /articles/:slug`, `GET /articles/feed`, `POST`/`DELETE /articles/:slug/favorite`, or `GET /articles?status=draft\|all` (portable `handlers.list` / `listArticles()` do not return `401`/`403`). |
 * | `403` | Signed-in non-author `PUT`/`DELETE /articles/:slug` on a published article, or cross-author `GET /articles?status=draft\|all` (requesting another user's `authorId`/`author`). |
 * | `404` | Missing article (`:slug` not found) or unauthorized non-author `GET`/`PUT`/`DELETE` (or favorite toggle) on an unpublished draft (no draft-slug oracle). |
 * | `503` | Enabled optional follow (`GET /articles/feed`) or reaction (`POST`/`DELETE /articles/:slug/favorite`, `?favoritedBy=`) backing storage table absent (`article.error.featureUnavailable`). |
 *
 * ## Compact Contract
 *
 * - **`Article` fields:** `tagList: string[]` is decoded in submission order with each tag trimmed, deduplicated by exact match, and case-preserved (no case-folding; direct service calls strip blank entries without count/length caps, while HTTP `createArticleSchema`/`updateArticleSchema` reject blank entries and cap at `ARTICLE_LIMITS.tagMaxCount` 20 x `tagMaxLength` 50 unless overridden); `status: 'draft' | 'published'` (defaults to `'published'`); `publishedAt: string | null` (`null` while in draft); `author?: ArticleAuthor | null` is optional and nullable (hydrated when `@molecule/api-resource-user` is loaded); `favoritesCount: number`; `favorited: boolean` (`false` when signed out).
 * - **Slug update policy (`preserveSlug`):** `UpdateArticleInput.preserveSlug` accepts `boolean | 'published'`. `createArticleRouter()` defaults `PUT /articles/:slug` to `'published'` (keeps published slugs stable on title edits, re-slugs unpublished drafts); direct `updateArticle()` regenerates the slug unless `preserveSlug` is `true` or `'published'`.
 * - **Pagination envelope (`PaginatedArticles`):** `GET /articles`, `GET /articles/feed`, `listArticles()`, and `getFeed()` return `{ data: Article[], total: number, limit: number, offset: number }` (default `limit: 20`, max `100`, default `offset: 0`, newest first). `GET /articles/tags` returns a bare `TagCount[]` array (`Array<{ tag: string, count: number }>`).
 * - **Access policy and draft privacy:** `createArticleRouter()`, `createArticleHandlers()`, or `registerArticleResourceAccess()` registers the `'article'` access policy, slug-to-UUID resolver, and `'articles' -> 'article'` alias. Drafts are author-only (`404` to non-authors on single read/update/delete, `401`/`403` on `status=draft|all` lists, excluded from tags/feed/favorites/comments); published updates/deletes by non-authors return `403`.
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
 * - **Access policy, draft privacy & HTTP statuses:** writes, `GET /articles/feed`, and `GET /articles?status=draft|all` require `res.locals.session.userId` (`401` if absent); author is always the session user. Drafts are author-only (`404` to non-authors on single read/write/delete, `403` cross-author `status=draft|all`, `400` invalid status/validation, `503` missing opt-in follow/reaction tables; direct `listArticles()` never throws `401`/`403`). `createArticleRouter()`, `createArticleHandlers()`, and `registerArticleResourceAccess()` register the `'article'` access policy, slug-to-UUID resolver, and `'articles' -> 'article'` alias so draft comments are blocked and authors can moderate comments.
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
