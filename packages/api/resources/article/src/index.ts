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
 * | `/express` router | `@molecule/api-resource-article/express`: `createArticleRouter`, `CreateArticleRouterOptions` (`.follows()`, `.reactions()`, `metadataSchema`, `createSchema`/`updateSchema`, `beforeSlugRoutes`, feed/favorites default `false`). |
 * | Root exports | `@molecule/api-resource-article`: `registerArticleResourceAccess`, `getArticleBySlug`, `allTags`, `createArticle`, `updateArticle`, `deleteArticle`, `listArticles`, `createArticleHandlers`, `ARTICLE_LIMITS`. |
 * | Envelopes & search | Lists/feed: `PaginatedArticles` (`{ data, total, limit, offset }`, `PaginatedResponse<Article>`). `GET /articles/tags`, `allTags()`: bare `TagCount[]`. `?q=`: bonded `@molecule/api-search` (`ilike` fallback if unbonded/no-token). |
 * | Auth & moderation | Default `'published'`; unauth writes/feed/`status=draft\|all`: `401`; drafts author-only (`404`). HTTP `status=draft\|all` scopes to viewer (`403` cross-author). Author moderates comments (`204` `DELETE`, `403` edit/bystander). |
 * | `preserveSlug` | Router `PUT /articles/:slug` defaults `'published'` (keeps published slugs, re-slugs drafts). Direct `updateArticle()` re-slugs unless `true`/`'published'`. Reserves `'feed'`, `'tags'`. |
 * | Limits & metadata | `ARTICLE_LIMITS` (`Validation Limits`). Default POST/PUT schemas omit `metadata` unless `metadataSchema` or full `createSchema`/`updateSchema` accepts it; narrow `unknown` (`typeof value === 'string'`) before JSX. |
 *
 * Direct `listArticles()` auth filtering never throws (empty drafts, published-only `all` fallback); `requireFavoritesStorage: true` throws `ArticleFeatureUnavailableError` when reactions storage is absent.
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
 * - `POST /articles` (auth): body `{ title, body, description?, tagList?, status?: 'draft' | 'published', metadata? }` (default POST/PUT schemas omit `metadata` unless `metadataSchema` is set; full `createSchema`/`updateSchema` overrides take precedence). Responds `201` with `Article`.
 * - `GET /articles` (public; auth for `status=draft|all`): `?q=` (case-insensitive search on title, description, body, tags), `?tag=`, `?authorId=` (legacy `?author=`), `?favoritedBy=` (when enabled), `?status=draft|published|all` (default `published`; HTTP `status=draft` and `status=all` require auth `401`, forbid cross-author `authorId` `403`, and scope strictly to the viewer's own articles so `status=all` returns only the viewer's drafts and published articles, excluding other authors), `?limit=` (default `20`, max `100`), `?offset=` (default `0`). Returns `200` `{ data: Article[], total, limit, offset }`.
 * - `GET /articles/feed` (auth, opt-in via `enableFeed: true` or `createArticleRouter.follows()`): `?limit=`, `?offset=`. Returns `200` `{ data: Article[], total, limit, offset }`.
 * - `GET /articles/tags` (public, before `:slug`): optional `?limit=` (omitted -> `allTags()`, supplied -> `popularTags(limit)`). Returns `200` `Array<{ tag: string, count: number }>`.
 * - `GET /articles/:slug` (public for published; author-only for drafts, `404` otherwise): returns `200` `Article`.
 * - `PUT /articles/:slug` (auth, author-only): `{ title?, description?, body?, tagList?, status?, preserveSlug?: boolean | 'published', metadata? }`. Returns `200` `Article` (`403` non-author published, `404` missing/draft).
 * - `DELETE /articles/:slug` (auth, author-only): returns `204` empty (`403` non-author published, `404` missing/draft).
 * - `POST` / `DELETE /articles/:slug/favorite` (auth, opt-in via `enableFavorites: true` or `createArticleRouter.reactions()`): idempotent toggle; returns `200` `Article`.
 *
 * `Article`: `{ id, slug, title, description, body, tagList, authorId, author?, status, publishedAt, metadata?, createdAt, updatedAt, favoritesCount, favorited }` (`metadata` is `Record<string, unknown> | undefined`; narrow values with `typeof value === 'string'` before rendering in JSX).
 *
 * | Caller / state | Article `PUT`/`DELETE` | Comment on article (`@molecule/api-resource-comment/express`) |
 * | --- | --- | --- |
 * | Unauthenticated | `401` (also feed, favorite, `status=draft\|all`) | `401` (`POST` unless `allowGuestComments: true`) |
 * | Hidden draft / missing | `404` (`GET`/`PUT`/`DELETE`/favorite; no oracle) | `404` (`GET`/`POST`/`PUT`/`DELETE`; no draft oracle) |
 * | Article author (parent moderator) | `200` `PUT` / `204` `DELETE` | `DELETE` any comment `204` (`action: 'moderate'`); `PUT` other's comment `403` |
 * | Comment author (published) | `403` on article writes | `200` own `PUT` / `204` own `DELETE` |
 * | Signed-in bystander (published) | `403` (also cross-author `status=draft\|all`) | `403` on both `PUT` and `DELETE` |
 *
 * Other statuses: `400` on validation failures (`ARTICLE_LIMITS` / Zod / invalid `?status=`); `503` when an enabled follow or reaction table is absent (`article.error.featureUnavailable`).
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
 * | `ARTICLE_LIMITS.metadataMaxBytes` | `16_384` | Plain JSON-compatible object, max `16_384` serialized UTF-8 bytes; default router schemas omit `metadata` unless `metadataSchema` or a full `createSchema`/`updateSchema` accepts it. |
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
 * // default POST/PUT schemas omit metadata unless metadataSchema or createSchema/updateSchema accepts it, feed/favorites opt-in.
 * const router = createArticleRouter({ enableFeed: false, enableFavorites: false })
 * export default router
 * ```
 *
 * @example
 * ```typescript
 * // Optional metadata allowlist, narrowing unknown values for JSX, and static route before :slug:
 * import { z } from 'zod'
 * import type { Article } from '@molecule/api-resource-article'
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
 * export function readSubtitle(article: Article): string {
 *   const value = article.metadata?.subtitle
 *   return typeof value === 'string' ? value : ''
 * }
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
 * provider automatically on create/update/delete and falls back to database `ilike`
 * when unbonded or when `?q=` has no alphanumeric tokens; there is no `initializeSearch` function.
 *
 * ### Behavioral Guarantees
 *
 * - **Express router & options (`/express`):** `createArticleRouter` (plus `.follows()`/`.reactions()`) omits `metadata` in default POST/PUT schemas (`201` create) unless `metadataSchema` is set (plain JSON + 16 KB cap), with full `createSchema`/`updateSchema` overrides taking precedence; also `preserveSlug` (`'published'`), `enableFeed`/`enableFavorites` (`false`; `503` if backing tables missing), `enableFavoritesFilter`, `rateLimit` (`true`), `registerAccessPolicy` (`true`), and `beforeSlugRoutes(router)`.
 * - **Search, tags & envelopes:** `GET /articles` (`?q=`, `?tag=`, `?authorId=`, `?favoritedBy=`, `?status=draft|published|all`, `?limit=` default `20` max `100`, `?offset=0`) and `/articles/feed` return `PaginatedArticles` (`{ data, total, limit, offset }`, newest first). `GET /articles/tags` returns bare `TagCount[]` (never `{ data }`), excluding drafts. Built-in tags are case-preserved and exact-deduplicated so blogs do not need `@molecule/api-resource-tag`.
 * - **Access, moderation & slugs:** Drafts are author-only (`404` non-author); HTTP `status=draft|all` requires auth (`401`/`403` cross-author) and scopes to viewer's own articles. `listArticles()` auth filtering never throws (empty drafts; published-only `all` fallback), while `requireFavoritesStorage: true` throws `ArticleFeatureUnavailableError` if reactions storage is absent. Author moderates comments (`DELETE` `204`, edit `403`; bystanders `403`). Router `PUT` keeps published slugs; direct `updateArticle()` re-slugs unless `preserveSlug` is `true` or `'published'`.
 * - **Metadata, limits & storage:** `Article.metadata` is `Record<string, unknown> | undefined`; narrow values (`typeof value === 'string'`) before JSX. `ARTICLE_LIMITS` (`400` on invalid payload): `titleMax: 300`, `descriptionMax: 1_000`, `bodyMax: 200_000`, `tagMaxLength: 50`, `tagMaxCount: 20`, `metadataMaxBytes: 16_384`. Owns `articles` and `article_tags` (`article_tags.articleId` = `articles.id`, `ON DELETE CASCADE`, ordered by `position`); setup SQL in `src/__setup__/` replays automatically.
 *
 * ### Additional Usage Notes
 *
 * - `createArticleRouter()` and `createArticleHandlers()` register article access, slug-to-UUID resolution and the plural alias by default; standalone service users call `registerArticleResourceAccess()`.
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
 * - [ ] Only the article author sees article edit/delete; another signed-in user's
 *   direct attempt returns 403 on published articles and 404 on drafts.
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
