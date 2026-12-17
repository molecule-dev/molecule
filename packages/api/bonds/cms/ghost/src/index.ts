/**
 * Ghost headless CMS provider for molecule.dev.
 *
 * @see https://docs.ghost.org/content-api
 *
 * @example
 * ```typescript
 * import { getEntryBySlug, listEntries, setProvider } from '@molecule/api-cms'
 * import { provider } from '@molecule/api-cms-ghost'
 *
 * // Bond Ghost once at startup (reads GHOST_* on each request).
 * setProvider(provider)
 *
 * interface GhostPostFields {
 *   title: string
 *   html: string | null
 *   feature_image: string | null
 *   tags?: { slug: string; name: string }[]
 * }
 *
 * // Published posts tagged `news`, newest first, 10 per page.
 * const page = await listEntries<GhostPostFields>({
 *   contentType: 'posts',
 *   filters: { tag: 'news' },
 *   orderBy: { field: 'published_at', direction: 'desc' },
 *   limit: 10,
 *   offset: 0,
 * })
 *
 * // One post by its slug; `null` → answer 404.
 * const post = await getEntryBySlug<GhostPostFields>('posts', 'welcome')
 * const heroUrl = post?.fields.feature_image // a plain image URL
 *
 * // Featured posts: pass booleans as booleans.
 * const featured = await listEntries({ contentType: 'posts', filters: { featured: true } })
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Ghost Content API with the runtime's
 *   global `fetch`** at `<GHOST_URL>/ghost/api/content/<resource>/`, with the
 *   `Accept-Version: v5.0` header and the Content API key as the `key` query
 *   parameter (Ghost's only way to send it). 10 s timeout, redirects refused,
 *   and the key never appears in an error or telemetry. `GHOST_BASE_URL`
 *   replaces `<GHOST_URL>/ghost/api/content` (a proxy or a test double).
 * - **Content types are the four Content API resources: `posts`, `pages`,
 *   `tags`, `authors`** (plural, exactly as Ghost names them; `post` throws a
 *   `TypeError` naming the four). `CmsEntry.contentType` is that resource.
 * - **Published content only.** The Content API has no drafts, so
 *   `preview: true` throws a tagged 503 `config.notConfigured` error instead
 *   of quietly returning published content. Read drafts through the Ghost
 *   Admin API.
 * - **Configuration is lazy and env-driven**: `GHOST_URL` (required, your
 *   Admin domain's API URL from Ghost Admin → Settings → Integrations, e.g.
 *   `https://example.ghost.io`; a subdirectory install keeps its path),
 *   `GHOST_CONTENT_API_KEY` (required, 26 hex characters) and `GHOST_BASE_URL`
 *   are read on EACH request, never at import time. A missing value throws a
 *   tagged 503 `config.notConfigured` error naming the variable; a malformed
 *   one (an http URL other than localhost, a URL that already ends in
 *   `/ghost/api/content`, an Admin API key `id:secret`) throws the same tag
 *   without echoing the value.
 * - **Single reads use the browse endpoints with an NQL filter**
 *   (`/posts/?filter=id:'…'`, `/posts/?filter=slug:'…'`), not `/posts/{id}/`,
 *   so a missing entry is an empty list (`null`) while a 404 always means a
 *   wrong `GHOST_URL` (it throws). `getEntry(id)` without `contentType`
 *   searches all four resources (four requests); pass `contentType` to make
 *   it one.
 * - **Filters become an NQL `filter`**: each `filters` entry is one
 *   `<field>:<value>` clause, joined with `+` (AND). Keys are Ghost's own
 *   snake_case field names and NQL shortcuts (`tag`, `author`, `featured`,
 *   `visibility`, `tags.slug`): letters, digits, `_` and `.` only, so a key
 *   can never add an operator or a clause — anything else throws a
 *   `TypeError`. String and number values are sent as NQL quoted strings with
 *   `'` and `"` escaped, so user input is always data. Two strings NQL cannot
 *   quote throw a `TypeError`: the empty string and one ending in `\`.
 *   Booleans are bare `true` / `false`; `featured` takes only `true`,
 *   `false`, `'true'` or `'false'` (a quoted `'true'` would match the wrong
 *   posts).
 * - **Entry mapping:** `id`, `slug`, `createdAt` / `updatedAt` /
 *   `publishedAt` (`created_at` / `updated_at` / `published_at`; tags and
 *   authors have no timestamps), and `fields` = the whole Ghost object as the
 *   Content API returns it (snake_case). Posts and pages include `authors`,
 *   `tags`, `primary_author` and `primary_tag`; tags and authors include
 *   `count.posts`. Images (`feature_image`, `profile_image`, …) are plain
 *   URLs, so there is nothing to resolve and no `getAsset()`.
 * - **`locale`:** Ghost has no per-entry locale, so by default `locale` is
 *   checked and otherwise ignored, and `CmsEntry.locale` stays unset.
 *   `createProvider({ localeTags: true })` follows Ghost's multi-language
 *   convention instead: posts and pages are filtered to the internal tag
 *   `#<locale>` (slug `hash-<locale>`, e.g. `#de`, `#pt-br`) and report that
 *   locale. Every language, the default one included, then needs its tag.
 * - **Paging:** `limit` 0–1000 (default 100), `offset` ≥ 0. Ghost pages by
 *   page number with at most 100 records per request, so the bond picks the
 *   page size that covers the window in one request, or reads 100-record
 *   pages in turn for a bigger window; `total` is Ghost's match count.
 *   Without `orderBy`, lists are ordered `updated_at desc,id asc`; with it,
 *   ties break on `id`. Tags include internal (`#`) tags unless you filter
 *   `visibility: 'public'`.
 * - **No answer throws `GhostApiError`** — a non-2xx response (401
 *   `UnauthorizedError` for a wrong key, 404 for a wrong `GHOST_URL`, 400
 *   `BadRequestError` with `code` `FILTER_KEY_REFUSED` for a field Ghost will
 *   not filter on), a refused redirect (`GHOST_URL` is not the Admin domain),
 *   a network failure, a timeout or an unreadable body — carrying `status`,
 *   `type` and `code`, after reporting it through `trackBondFailure`. It is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500. Never treat it as "not found".
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './provider.js'
export * from './query.js'
export * from './secrets.js'
export * from './types.js'
