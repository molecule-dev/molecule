/**
 * Articles and blog posts for molecule.dev.
 *
 * Articles with unique slugs, draft/publish status (`status: 'draft' | 'published'`,
 * `publishedAt`), case-insensitive search (`?q=`), tags, favorites, a feed of the
 * authors a user follows, and lists filtered by status, search query, tag, author and
 * who favorited them — the domain of a blog, a Medium-style platform (RealWorld
 * "Conduit"), a news or docs site. Favorites are `@molecule/api-resource-reaction`
 * reactions and the feed reads `@molecule/api-resource-follow`'s follows, so they are
 * the same favorites and follows the rest of the app sees.
 *
 * **Tables this package owns: `articles` and `article_tags`.** The join between them is
 * `article_tags.articleId` = `articles.id` (a declared FK, `ON DELETE CASCADE`; `("articleId", "tag")` is
 * unique, and `article_tags.position` is the order the tags were given in). It also ships
 * `src/__setup__/reactions.sql` and `src/__setup__/follows.sql`, which create the `reactions` and `follows` tables it reads by name.
 *
 * **Edit the scaffold's Express routes in `api/src/handlers/articles.ts`.** Adjust paths,
 * request fields and JSON there. Use `createArticle`, `updateArticle`, `deleteArticle`,
 * `setFavorite` and the read services for validation, ownership and storage.
 *
 * Apps using the package's own handler map can call `createArticleHandlers({ mapRequest, mapResponse })`.
 * `mapRequest` can unwrap bodies and resolve query filters. For a list, put resolved user
 * ids in `query.authorId` and `query.favoritedBy`, the same names used by `listArticles`.
 * Async `mapResponse` can batch-load author profiles, omit fields from list items,
 * rename pagination keys, wrap results, or translate error statuses and bodies. It receives errors
 * and empty deletes too. Set the authenticated user on `res.locals.session.userId`.
 * For profile projection, pass the page's `authorId`s once to
 * `getPublicProfiles(ids)` from `@molecule/api-resource-user` and
 * `getFollowedIds(viewerId, 'user', ids)` from `@molecule/api-resource-follow`.
 * Join those maps while projecting the page. This keeps the page at two relationship
 * queries even when many entries share an author; per-entry lookups repeat the same work.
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
 * @module
 * @example
 * ```typescript
 * import { routes, requestHandlerMap } from '@molecule/api-resource-article'
 *
 * // Wire routes into your Express app via mlcl inject:
 * // POST   /articles                   create (signed in; optional status: 'draft' | 'published', default 'published')
 * // GET    /articles                   ?tag= &authorId= &favoritedBy= &status=published|draft|all &q= &limit= &offset=
 * // GET    /articles/feed              authors the signed-in user follows
 * // GET    /articles/tags              every tag in use, most-used first (?limit= caps it)
 * // GET    /articles/:slug
 * // PUT    /articles/:slug             author only; a new title gives a new slug
 * // DELETE /articles/:slug             author only
 * // POST   /articles/:slug/favorite    idempotent
 * // DELETE /articles/:slug/favorite    idempotent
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
 * // RealWorld's `GET /api/tags` returns EVERY tag in use — that is `allTags()`,
 * // not `popularTags()`, whose default is the top 20:
 * import { allTags } from '@molecule/api-resource-article'
 *
 * router.get('/api/tags', async (_req, res) => {
 *   res.json({ tags: (await allTags()).map((tag) => tag.tag) })
 * })
 * ```
 *
 * @remarks
 * - **A scaffold that lists this package already has these tables** — its `__setup__` SQL is
 *   copied into the app at create time and replayed on every boot, so do not copy it into
 *   `api/migrations/` yourself. This package ships every table it reads, four in
 *   all. `src/__setup__/articles.sql` creates the `articles` and `article_tags` tables;
 *   `src/__setup__/articles_position.sql` adds the `position` column to a database whose
 *   `article_tags` predates it; `src/__setup__/reactions.sql` and `src/__setup__/follows.sql` create the
 *   `reactions` and `follows` tables, which this package reads directly by name
 *   on every response (favorites) and on its feed (who a reader follows). Those
 *   last two are copies of `@molecule/api-resource-reaction`'s and
 *   `@molecule/api-resource-follow`'s own setup files, statement for statement,
 *   and each creates its table only if it is not there yet, so an app that also
 *   installs those packages runs both copies harmlessly. A scaffold copies the
 *   tables a package's registry entry declares, and this one declares all four,
 *   so a project that installs only this package gets every table its endpoints
 *   need. Applying `src/__setup__/articles.sql` alone leaves every article response failing
 *   with `no such table: reactions`.
 * - **`article_tags` keeps the order the tags were given in**, in its `position`
 *   column (0-based). An app that reads the join table itself must order by
 *   `position` — a submission-order assertion (`tagList[0]`, `tagList[1]`) reads
 *   the wrong tag otherwise. `Article.tagList` is already in that order.
 * - **Tags: `allTags()` is every tag in use; `popularTags(limit)` is the top 20
 *   by default.** A `GET /tags` endpoint (RealWorld's `GET /api/tags`, which
 *   returns the whole list) built on `popularTags()` with no argument drops
 *   every tag past the twentieth as soon as the database holds more than 20 —
 *   call `allTags()` for that endpoint, and pass a `limit` only where the caller
 *   asked for the N most-used. The package's own `GET /articles/tags` route does
 *   exactly this: no `?limit=` is the whole list.
 *   Catalog counts scan bounded pages through the bonded database; a provider's
 *   single-read safety cap never truncates the catalog or its popularity counts.
 *
 * - **Lists are newest first and paginated** — `{ data, total, limit, offset }`,
 *   at most 100 per page. `createArticle` stamps `createdAt` strictly increasing
 *   and `updateArticle` always moves `updatedAt` forward, so newest-first order
 *   and a changed `updatedAt` hold even within one millisecond — an app never
 *   re-stamps these columns itself.
 * - **Slugs are unique and stable.** The first "Hello World" is `hello-world`,
 *   the next `hello-world-2`; `feed` and `tags` are never used (they are routes).
 *   Changing the title updates the slug by default — pass `preserveSlug: true`
 *   to `updateArticle` (or `PUT /articles/:slug`) to keep published permalinks
 *   stable across title edits, or look up by immutable ID with `getArticleById`.
 * - **The author is the session user**, always: create ignores any client
 *   author, and update/delete answer 403 to anyone else.
 * - **Drafts and publishing**: `status` defaults to `'published'` on create (setting
 *   `publishedAt`). Pass `status: 'draft'` to save an unpublished draft (`publishedAt: null`),
 *   and update `status: 'published'` to publish it. Drafts are hidden from anonymous readers,
 *   other users, public feeds, and tag lists; `GET /articles?status=draft` or `?status=all`
 *   returns the signed-in author's own drafts, and `GET /articles/:slug` returns a draft only
 *   to its author.
 * - **Search**: `GET /articles?q=term` (or `listArticles({ q })`) performs a case-insensitive
 *   substring match across `title`, `description`, `body`, and `tagList`, composable with
 *   `tag`, `authorId`, `favoritedBy`, `status`, and pagination.
 * - **Reads of published articles are public**; `favorited` is `false` without a signed-in viewer.
 * - Article bodies are stored as given. Render markdown with
 *   `@molecule/app-markdown` + a provider (sanitized HTML) on the client.
 * - Comments on articles: `@molecule/api-resource-comment` with resource type
 *   `'article'` and the article id. Importing this package automatically registers
 *   an article visibility policy with `@molecule/api-resource-comment` so draft
 *   articles cannot receive comments and draft comments stay hidden from non-authors.
 *   An API whose comment ids are integers (RealWorld's) creates them with
 *   `createNumberedComment` and finds them with `getCommentByNumber`.
 *
 * @e2e
 * Integration checklist — drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix — not a skip:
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
