/**
 * Articles and blog posts for molecule.dev: unique slugs, draft/publish status
 * (`status: 'draft' | 'published'`, `publishedAt`), search (`?q=`), tags, optional
 * favorites (`@molecule/api-resource-reaction`), and followed-author feeds
 * (`@molecule/api-resource-follow`).
 *
 * **Tables owned: `articles` and `article_tags`** (`article_tags.articleId` =
 * `articles.id`, `ON DELETE CASCADE`, unique `("articleId", "tag")`, ordered by
 * `article_tags.position`). Runs standalone with zero extra tables when follow and
 * reaction packages are not installed.
 *
 * **Router & handlers:** mount `createArticleRouter(options?)` from
 * `@molecule/api-resource-article/express` (options: `metadataSchema`,
 * `createSchema`/`updateSchema`, `preserveSlug`, `enableFeed`, `enableFavorites`,
 * `enableFavoritesFilter`, `beforeSlugRoutes`, `rateLimit`, `registerAccessPolicy`),
 * or adapt wire envelopes with `createArticleHandlers({ mapRequest, mapResponse })`
 * (set `res.locals.session.userId`; batch-load profiles with `getPublicProfiles(ids)`
 * and `getFollowedIds(viewerId, 'user', ids)`):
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
 * // For a custom list route, resolve public handles to user ids in the app.
 * // Pass those ids as authorId and favoritedBy, and the current reader as viewerId.
 * export async function listEntryPreviews(filters: ListArticlesOptions) {
 *   const { data, total } = await listArticles(filters)
 *   return {
 *     entries: data.map(({ id, slug, title, favorited }) => ({ id, slug, title, favorited })),
 *     entriesCount: total,
 *   }
 * }
 * ```
 *
 * **Exact Router vs Service Contract:**
 * - **Express router (`createArticleRouter`) vs `listArticles()`:** on HTTP
 *   `GET /articles` (e.g. `GET /api/articles`), `status=draft` or `status=all`
 *   requires authentication (`401` if signed out) and enforces author ownership
 *   (`403` when requesting another user's `authorId`/`author`, otherwise scoped to
 *   the signed-in user; invalid `status` returns `400`). Direct `listArticles()`
 *   calls (and portable `createArticleHandlers().list`) never throw or return
 *   `401`/`403`: unauthorized `status: 'draft'` returns `{ data: [], total: 0, limit, offset }`,
 *   and unauthorized `status: 'all'` falls back to `'published'` only.
 * - **Query params & pagination:** `GET /articles` accepts `status` (`'draft' | 'published' | 'all'`,
 *   default `'published'`), `authorId` (legacy alias `author`), `tag` (exact case-preserved
 *   match), `q` (case-insensitive search across title, description, body, tags),
 *   `favoritedBy` (when `enableFavorites` or `enableFavoritesFilter` is enabled), `limit`
 *   (default `20`, max `100`), and `offset` (default `0`; pagination uses `limit`/`offset`,
 *   not `page`). Lists return `{ data: Article[], total, limit, offset }` newest first;
 *   `GET /articles/tags` returns a bare `Array<{ tag: string, count: number }>` (not `{ data }`).
 * - **Slug stability & comment authorization:** `createArticleRouter()` defaults
 *   `PUT /articles/:slug` to `preserveSlug: 'published'` (published slugs stay stable on
 *   title edits, unpublished drafts re-slug), while direct `updateArticle()` re-slugs unless
 *   `preserveSlug` is `true` or `'published'`. `registerArticleResourceAccess()` (auto-called
 *   by `createArticleRouter()` and `createArticleHandlers()`) registers `checkArticleResourceAccess`,
 *   slug-to-UUID `resolveArticleResourceId`, and `'articles' -> 'article'` so comments on drafts
 *   are blocked until published, draft comments stay hidden from non-authors, and article authors
 *   can moderate comments on their own posts.
 * **HTTP Status Matrix (`createArticleRouter`):**
 *
 * | Status | When returned |
 * | --- | --- |
 * | `400` | Validation failure on `POST /articles` or `PUT /articles/:slug` (`ARTICLE_LIMITS` / Zod schema, including `metadata` when `metadataSchema` is configured), or invalid `?status=` parameter on `GET /articles` (must be `'draft' \| 'published' \| 'all'`). |
 * | `401` | Unauthenticated request on `POST /articles`, `PUT`/`DELETE /articles/:slug`, `GET /articles/feed`, `POST`/`DELETE /articles/:slug/favorite`, or `GET /articles?status=draft\|all` (portable `handlers.list` / `listArticles()` do not return `401`/`403`). |
 * | `403` | Signed-in non-author `PUT`/`DELETE /articles/:slug` on a published article, or cross-author `GET /articles?status=draft\|all` (requesting another user's `authorId`/`author`). |
 * | `404` | Missing article (`:slug` not found) or unauthorized non-author `GET`/`PUT`/`DELETE` (or favorite toggle) on an unpublished draft (no draft-slug oracle). |
 * | `503` | Enabled optional follow (`GET /articles/feed`) or reaction (`POST`/`DELETE /articles/:slug/favorite`, `?favoritedBy=`) backing storage table absent (`article.error.featureUnavailable`). |
 *
 * Use the resulting map's handlers on the app's routes. For distinct route projections,
 * create separate maps with separate options. The static `requestHandlerMap` keeps the
 * native flat-body/raw-article format. A list can combine tag, author and favorites
 * filters with limit and offset. The list reads `author` as a legacy alias when
 * `authorId` is absent or blank. If a requested handle cannot be resolved, return
 * `{ response: { statusCode: 200, body: { data: [], total: 0, limit, offset } } }`
 * from `mapRequest` to let `mapResponse` project the empty page.
 * `getFeed(viewerId, { limit, offset })` handles the followed-author view.
 * The services read the package's tables, so a differently named table with its own
 * schema needs its own persistence.
 *
 * **Need only a lookup in a custom route?** `findArticleRow(slug)` returns the stored
 * `ArticleRow` or `null`. `getArticleBySlug(slug, viewerId?)` returns an `Article` or
 * `null`, with ordered tags, favorite count and the viewer's `favorited` state.
 * Both read this package's `articles` table. Keep your route, author-profile lookup
 * and response projection local; call these functions instead of copying the slug query.
 * `uniqueArticleSlug(title, excludeId?)` exposes the same free-slug policy used by
 * `createArticle` and `updateArticle`, including reserved route words and the
 * `article` fallback. Use it for a custom workflow that needs a slug before writing;
 * use `createArticle` for a normal create. It checks availability without reserving
 * a slug, so retain the UNIQUE index and retry a conflicting insert. A different
 * table can use `uniqueSlugInTable(table, column, title, { excludeId })` from
 * `@molecule/api-slug`; its general policy does not reserve this resource's routes.
 *
 * ```typescript
 * import { findArticleRow } from '@molecule/api-resource-article'
 *
 * const slug = 'release-notes'
 * const row = await findArticleRow(slug)
 * // Map row (or null) into this API's response. Use getArticleBySlug for hydrated fields.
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
 * ## Compact Contract
 *
 * - **`Article` fields:** `tagList: string[]` is decoded in submission order with each tag trimmed, deduplicated by exact match, and case-preserved (no case-folding; direct service calls strip blank entries without count/length caps, while HTTP `createArticleSchema`/`updateArticleSchema` reject blank entries and cap at `ARTICLE_LIMITS.tagMaxCount` 20 x `tagMaxLength` 50 unless overridden); `status: 'draft' | 'published'` (defaults to `'published'`); `publishedAt: string | null` (`null` while in draft); `author?: ArticleAuthor | null` is optional and nullable (hydrated when `@molecule/api-resource-user` is loaded); `favoritesCount: number`; `favorited: boolean` (`false` when signed out).
 * - **Slug update policy (`preserveSlug`):** `UpdateArticleInput.preserveSlug` accepts `boolean | 'published'`. `createArticleRouter()` defaults `PUT /articles/:slug` to `'published'` (keeps published slugs stable on title edits, re-slugs unpublished drafts); direct `updateArticle()` regenerates the slug unless `preserveSlug` is `true` or `'published'`.
 * - **Pagination envelope (`PaginatedArticles`):** `GET /articles`, `GET /articles/feed`, `listArticles()`, and `getFeed()` return `{ data: Article[], total: number, limit: number, offset: number }` (default `limit: 20`, max `100`, default `offset: 0`, newest first). `GET /articles/tags` returns a bare `TagCount[]` array (`Array<{ tag: string, count: number }>`).
 * - **Access policy and draft privacy:** `createArticleRouter()`, `createArticleHandlers()`, or `registerArticleResourceAccess()` registers the `'article'` access policy, slug-to-UUID resolver, and `'articles' -> 'article'` alias. Drafts are author-only (`404` to non-authors on single read/update/delete, `401`/`403` on `status=draft|all` lists, excluded from tags/feed/favorites/comments); published updates/deletes by non-authors return `403`.
 *
 * @module
 * @example
 * ```typescript
 * // Quick Start: mount the secure Express router with an explicit metadata allowlist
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
 *   // Pass enableFeed: true / enableFavorites: true when follow/reaction packages are installed.
 *   // Register custom static /articles/* routes in beforeSlugRoutes so /articles/:slug does not shadow them:
 *   beforeSlugRoutes: (r) => {
 *     r.get('/articles/featured', (_req, res) => res.json({ data: [] }))
 *   },
 * })
 *
 * // Mounts POST/GET /articles, GET /articles/tags, and GET/PUT/DELETE /articles/:slug by default.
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
 * import { allTags } from '@molecule/api-resource-article'
 *
 * router.get('/api/tags', async (_req, res) => {
 *   res.json({ tags: (await allTags()).map((tag) => tag.tag) })
 * })
 * ```
 *
 * @remarks
 * ### Operation Map
 *
 * Use these exact server-side exports (there are no `getArticle`, `initializeSearch`,
 * or `ArticleRouterOptions` exports in this package):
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
 * - **Express router import and mounting (`@molecule/api-resource-article/express`):**
 *   import `createArticleRouter` (and standalone `createArticleRouter.follows()` /
 *   `createArticleRouter.reactions()`) from `@molecule/api-resource-article/express`
 *   so the root package stays free of Express runtime imports. Options:
 *   `metadataSchema` (omits client `metadata` by default; enforces 16 KB UTF-8 cap
 *   when provided), `createSchema`/`updateSchema`, `preserveSlug` (default `'published'`),
 *   `enableFeed` (default `false`), `enableFavorites` (default `false`),
 *   `enableFavoritesFilter` (defaults to `enableFavorites`), `rateLimit` (default `true`),
 *   `registerAccessPolicy` (default `true`), and `beforeSlugRoutes(router)` for static
 *   `/articles/*` routes mounted before `/articles/:slug`.
 * - **Authentication:** writes (`POST /articles`, `PUT`/`DELETE /articles/:slug`,
 *   favorite toggles), `GET /articles/feed`, and `GET /articles?status=draft|all`
 *   require an authenticated session (`res.locals.session.userId`, else `401`). The
 *   author is always the session user (client `authorId` on create is ignored).
 *   Published reads are public (`favorited` is `false` when signed out).
 * - **IDs vs slugs:** articles have immutable UUID `id`s and unique `slug`s derived
 *   from `title` (`RESERVED_ARTICLE_SLUGS` reserves `'feed'` and `'tags'`; empty
 *   titles fall back to `'article'`). HTTP single-article routes address `:slug`.
 *   With `preserveSlug: 'published'` (default on HTTP `PUT`), published articles keep
 *   their slug across title edits while unpublished drafts re-slug.
 * - **Query parameters:** `GET /articles` accepts `?q=` (case-insensitive search
 *   across title, description, body, tags), `?tag=`, `?authorId=` (legacy `?author=`),
 *   `?favoritedBy=` (when enabled), `?status=draft|published|all` (default `'published'`),
 *   `?limit=` (default `20`, max `100`), and `?offset=` (default `0`).
 *   `GET /articles/tags` accepts optional `?limit=` (omitted returns all tags in use;
 *   supplied caps via `popularTags(limit)`).
 * - **Exact response shapes:**
 *   - `GET /articles/tags` returns a BARE JSON array `TagCount[]` (`Array<{ tag: string, count: number }>`), NOT a `{ data }` envelope, ordered most-used first (ties alphabetical), excluding drafts.
 *   - `GET /articles` and `GET /articles/feed` return `{ data: Article[], total, limit, offset }`.
 *   - `POST /articles` returns `201` with `Article`; `GET`/`PUT /articles/:slug` and favorite toggles return `200` with `Article`; `DELETE /articles/:slug` returns `204` empty.
 * - **HTTP error statuses and access policy:** `400` validation failure (`ARTICLE_LIMITS`:
 *   title `<= 300`, description `<= 1_000`, body `<= 200_000`, tags `<= 20` of `<= 50` chars,
 *   metadata `<= 16_384` UTF-8 bytes) or invalid `?status=` parameter; `401` unauthenticated;
 *   `403` non-author write on a
 *   published article or cross-author `status=draft|all` list; `404` missing article OR
 *   non-author access to a draft (avoiding a draft-slug oracle); `503` when optional
 *   follow/reaction storage tables are absent. Calling `createArticleRouter()`,
 *   `createArticleHandlers()`, or `registerArticleResourceAccess()` registers the
 *   `'article'` access policy, slug-to-UUID canonical resolver, and `'articles' -> 'article'`
 *   alias so draft comments are blocked and article authors can moderate comments on their posts.
 *
 * - **A scaffold that lists this package already has these tables:** its `__setup__` SQL is
 *   copied into the app at create time and replayed on every boot, so do not copy it into
 *   `api/migrations/` yourself. `src/__setup__/articles.sql` creates the `articles` and
 *   `article_tags` tables; `src/__setup__/articles_position.sql` and
 *   `src/__setup__/articles_status.sql` upgrade pre-existing databases. When
 *   `@molecule/api-resource-reaction` or `@molecule/api-resource-follow` are also installed,
 *   favorites (`setFavorite`) and followed-author feeds (`getFeed`) activate automatically;
 *   without them, `articles` runs standalone with `favoritesCount: 0` and no extra tables.
 * - **`article_tags` keeps the order the tags were given in**, in its `position`
 *   column (0-based). An app that reads the join table itself must order by
 *   `position`; a submission-order assertion (`tagList[0]`, `tagList[1]`) reads
 *   the wrong tag otherwise. `Article.tagList` is already in that order.
 * - **Express router factory (`@molecule/api-resource-article/express`):**
 *   Import `createArticleRouter` from the dedicated `/express` subpath so the root
 *   `@molecule/api-resource-article` entry point stays free of runtime Express imports.
 *   `createArticleRouter(options?)` returns a complete Express `Router` with write-route
 *   rate limiting (`rateLimit`: default `true` via `rateLimitResourceRoute('article:write', getUserId)`,
 *   or pass `false` or a custom `RequestHandler`), explicit resource access policy registration
 *   (`registerAccessPolicy`: default `true`, calling `registerArticleResourceAccess()` without
 *   overwriting existing custom policies), static `/articles/tags` (and optional `/articles/feed`)
 *   routes plus optional `beforeSlugRoutes(router)` mounted before `/articles/:slug`, opt-in
 *   feature toggles (`enableFeed`: default `false`, `enableFavorites`: default `false`,
 *   `enableFavoritesFilter`: defaults to `enableFavorites`), `preserveSlug` (default `'published'`),
 *   optional `metadataSchema` allowlisting (validating plain JSON-compatible records within 16 KB
 *   UTF-8), and optional `createSchema`/`updateSchema` overrides. Enabling `enableFeed`,
 *   `enableFavorites`, or `enableFavoritesFilter` validates optional peer package availability
 *   at factory creation and returns HTTP `503` (`article.error.featureUnavailable`) if the backing
 *   storage table is absent (call `verifyArticleFeatureAvailability({ follows, reactions })` at
 *   async startup to fail fast before listening). Standalone sub-router factories
 *   `createArticleRouter.follows()` (`createArticleFollowsRouter`) and
 *   `createArticleRouter.reactions()` (`createArticleReactionsRouter`) let scaffolds mount optional
 *   feature routers separately.
 * - **Validation limits (`ARTICLE_LIMITS`)**: exact limits enforced by
 *   `createArticleSchema` and `updateArticleSchema`:
 *   `titleMax: 300`, `descriptionMax: 1_000`, `bodyMax: 200_000`,
 *   `tagMaxLength: 50`, `tagMaxCount: 20`, and `metadataMaxBytes: 16_384`
 *   (serialized UTF-8 bytes via `Buffer.byteLength`). `title` and `body` are
 *   trimmed and must be non-empty (`min(1)`); blank titles or bodies are rejected
 *   with HTTP `400` (`article.error.validationFailed`).
 * - **Public HTTP schema vs service input (`metadata` allowlisting):**
 *   `createArticleSchema` and `updateArticleSchema` accept optional `metadata`
 *   (up to `16_384` UTF-8 bytes), but `createArticleRouter()` omits `metadata` at
 *   the public HTTP boundary by default (`.omit({ metadata: true })`) so
 *   unconstrained client metadata is not accepted. Pass `metadataSchema` to
 *   `createArticleRouter({ metadataSchema })` to allowlist specific metadata keys
 *   on both `POST /articles` and `PUT /articles/:slug` while keeping the 16 KB
 *   serialized UTF-8 ceiling enforced at the HTTP boundary. Direct service calls
 *   (`createArticle`, `updateArticle`) accept `metadata` (up to `16_384` UTF-8
 *   bytes) and accept `tagList` as `string[]` (trimmed, blank entries stripped,
 *   deduplicated by exact match, and case-preserved in first-seen order, without
 *   the HTTP 20-tag or 50-char caps) for bulk imports.
 * - **Built-in tags and `GET /articles/tags`:** `articles` already includes
 *   built-in tags (`tagList`, `allTags()`, `popularTags(limit)`, `GET /articles/tags`),
 *   so blog and publishing apps do not need `@molecule/api-resource-tag` unless
 *   they need standalone cross-resource tagging. Tags are trimmed, exact-deduplicated,
 *   and case-preserved in submission order (never lowercased or case-folded, so
 *   `?tag=` filters match stored casing and tag counts keep distinct casings separate).
 *   `GET /articles/tags` is mounted
 *   before `/articles/:slug` and returns `TagCount[]` (`Array<{ tag, count }>`)
 *   ordered most-used first (ties alphabetical), excluding draft articles: with
 *   no `?limit=` it calls `allTags()` (every tag in use), and with `?limit=N` it
 *   calls `popularTags(N)` (`popularTags()` defaults to `20` when called directly).
 *   Catalog counts scan bounded pages through the bonded database, so a provider's
 *   single-read safety cap never truncates the catalog or its popularity counts.
 * - **Search and list signature (`listArticles`):**
 *   `listArticles(options?: ListArticlesOptions): Promise<PaginatedArticles>` accepts
 *   `{ tag?, authorId?, favoritedBy?, status?: 'draft' | 'published' | 'all', q?, limit?, offset?, viewerId?: string | null }`
 *   (use `ArticleListQuery` = `Omit<ListArticlesOptions, 'viewerId'>` for public
 *   `GET /articles` query params). Returns `{ data: Article[], total, limit, offset }`
 *   ordered newest first (`createdAt` desc), with `limit` defaulting to `20` and
 *   capped at `MAX_ARTICLES_PAGE` (`100`) and `offset` defaulting to `0`.
 *   `q` performs case-insensitive search across `title`, `description`, `body`,
 *   and `tagList` (using a bonded `@molecule/api-search` provider when configured,
 *   or database `ilike` fallback), composable with every other filter.
 *   `getFeed(userId, { limit?, offset? })` returns the same `{ data, total, limit, offset }`
 *   shape. `createArticle` stamps `createdAt` strictly increasing and
 *   `updateArticle` always moves `updatedAt` forward, so newest-first order and a
 *   changed `updatedAt` hold even within one millisecond; an app never re-stamps
 *   these columns itself.
 * - **Slug identity (`preserveSlug`):** slugs are unique and derived from `title`
 *   via `uniqueArticleSlug(title, excludeId?)` (first "Hello World" is `hello-world`,
 *   next `hello-world-2`; `RESERVED_ARTICLE_SLUGS` reserves `'feed'` and `'tags'`;
 *   empty normalized titles fall back to `'article'`). On title edits,
 *   `updateArticle` regenerates the slug when `preserveSlug` is omitted or `false`,
 *   keeps the existing slug when `preserveSlug: true`, and keeps the slug once
 *   published (`status === 'published'` or `publishedAt !== null`) while still
 *   re-slugging unpublished drafts when `preserveSlug: 'published'`. The scaffolded
 *   `PUT /articles/:slug` route defaults `preserveSlug` to `'published'`.
 * - **Publication default and private draft visibility:** `status` defaults to
 *   `'published'` on `createArticle` (setting `publishedAt = createdAt`). Pass
 *   `status: 'draft'` for an unpublished draft (`publishedAt: null`), and update
 *   `status: 'published'` to publish it (`publishedAt = updatedAt`). Drafts are
 *   strictly private to their author (`viewerId === row.authorId`):
 *   `getArticleBySlug(slug, viewerId?)` and `getArticleById(id, viewerId?)` return
 *   `null` to non-authors; `listArticles` defaults to `'published'` and returns an
 *   empty page for `status: 'draft'` without a matching `viewerId` (the scaffolded
 *   `GET /articles` route rejects unauthenticated `status=draft`/`all` with `401`
 *   and cross-author `authorId` with `403`); `updateArticle` and `deleteArticle`
 *   return `{ status: 'not_found' }` (`404`, not `403`, to avoid a draft-slug
 *   oracle) to non-authors on drafts and `{ status: 'forbidden' }` (`403`) on
 *   published articles; `setFavorite`, `getFeed`, and tag queries exclude drafts.
 * - **The author is the session user**, always: create ignores any client
 *   author, and update/delete answer `403` to anyone else on published articles.
 * - **Reads of published articles are public**; `favorited` is `false` without a signed-in viewer.
 * - Article bodies are stored as given. Render markdown with
 *   `@molecule/app-markdown` + a provider (sanitized HTML) on the client.
 * - Comments on articles: `@molecule/api-resource-comment` with resource type
 *   `'article'` (or alias `'articles'`, normalized to `'article'`) and the article id (or
 *   slug, which resolves to the immutable article UUID when the article policy is registered).
 *   Calling `createArticleRouter()`, `createArticleHandlers()`, invoking any default portable
 *   handler, or calling `registerArticleResourceAccess()` registers
 *   `checkArticleResourceAccess`, `resolveArticleResourceId`, and the `'articles' -> 'article'`
 *   alias without mutating state on bare import, so draft articles cannot receive comments,
 *   draft comments stay hidden from non-authors, comments are stored under `('article', uuid)`
 *   even when posted by slug or plural alias, and article authors can moderate comments on
 *   their own articles. An API whose comment ids are integers creates them with
 *   `createNumberedComment` and finds them with `getCommentByNumber`.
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
