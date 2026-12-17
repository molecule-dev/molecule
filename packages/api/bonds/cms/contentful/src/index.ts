/**
 * Contentful headless CMS provider for molecule.dev.
 *
 * @see https://www.contentful.com/developers/docs/references/content-delivery-api/
 *
 * @example
 * ```typescript
 * import { getEntryBySlug, listEntries, requireProvider, setProvider } from '@molecule/api-cms'
 * import type { CmsAsset } from '@molecule/api-cms'
 * import { provider } from '@molecule/api-cms-contentful'
 *
 * // Bond Contentful once at startup (reads CONTENTFUL_* on each request).
 * setProvider(provider)
 *
 * interface PostFields {
 *   title: string
 *   heroImage?: CmsAsset
 * }
 *
 * // Published posts in the `news` category, newest first, 10 per page.
 * const page = await listEntries<PostFields>({
 *   contentType: 'blogPost',
 *   locale: 'en-US',
 *   filters: { category: 'news' },
 *   orderBy: { field: 'publishDate', direction: 'desc' },
 *   limit: 10,
 * })
 *
 * // One post by its `slug` field; `null` → answer 404.
 * const post = await getEntryBySlug<PostFields>('blogPost', 'hello-world', { locale: 'en-US' })
 * const heroUrl = post?.fields.heroImage?.url // linked asset, already resolved
 *
 * // One published asset by ID.
 * const asset = await requireProvider().getAsset?.('nyancat')
 * ```
 * @remarks
 * - **Zero dependencies — talks to Contentful with the runtime's global
 *   `fetch`**: the Content Delivery API (`https://cdn.contentful.com`) for
 *   published content and the Content Preview API
 *   (`https://preview.contentful.com`) for `preview: true`, at
 *   `/spaces/<CONTENTFUL_SPACE_ID>/environments/<CONTENTFUL_ENVIRONMENT>/entries`
 *   and `/assets`. 10 s timeout, redirects refused, the token in the
 *   `Authorization: Bearer` header (never the URL). `CONTENTFUL_BASE_URL`
 *   replaces both hosts (a proxy or a test double).
 * - **Single reads use the collection endpoints** (`/entries?sys.id=…`,
 *   `/assets?sys.id=…`), not `/entries/{id}`: the collection response carries
 *   `includes`, so a single entry gets its linked assets resolved exactly
 *   like a list, and a missing entry is an empty list (`null`) while a 404
 *   always means a wrong space or environment (it throws).
 * - **Configuration is lazy and env-driven**: `CONTENTFUL_SPACE_ID` and
 *   `CONTENTFUL_ACCESS_TOKEN` (required), `CONTENTFUL_PREVIEW_TOKEN`
 *   (required only for `preview: true`), `CONTENTFUL_ENVIRONMENT` (default
 *   `master`) and `CONTENTFUL_BASE_URL` are read on EACH request, never at
 *   import time. A missing value throws a tagged 503 `config.notConfigured`
 *   error naming the variable; a malformed one throws the same tag. A preview
 *   read without `CONTENTFUL_PREVIEW_TOKEN` throws rather than silently
 *   returning published content.
 * - **Filters become `fields.<key>=<value>` parameters** (keys starting with
 *   `sys.` or `fields.` are used as given, e.g. `sys.id`). Values are
 *   URL-encoded data. Keys must be plain field paths, so a key can never add
 *   an operator such as `[ne]` or a parameter such as `select`; anything else
 *   throws a `TypeError`. `orderBy.field` maps the same way.
 * - **Entry mapping:** `id` = `sys.id`, `contentType` =
 *   `sys.contentType.sys.id`, `slug` = the `slug` field
 *   (`createProvider({ slugField })` to change it), `locale` = `sys.locale`,
 *   `createdAt` / `updatedAt` = `sys.createdAt` / `sys.updatedAt`.
 *   `publishedAt` = `sys.updatedAt` on the Delivery API, where every entry is
 *   a published version; preview reads leave it unset.
 * - **Linked assets are resolved** from the response's `includes.Asset`:
 *   every `{ sys: { type: 'Link', linkType: 'Asset', id } }` in `fields`,
 *   including rich-text `data.target` links, becomes a `CmsAsset` with an
 *   absolute `https:` URL, title (or file name), MIME type, size and image
 *   dimensions. Links to unpublished or missing assets keep their link
 *   shape. Links to other ENTRIES are not resolved — read them with
 *   `getEntry()`.
 * - **`locale`** localizes field values (`locale=de-DE`); `locale: '*'`
 *   returns every locale as `{ 'en-US': …, 'de-DE': … }` maps, so `slug` is
 *   then unset and your field types must expect maps.
 * - **Paging:** `limit` 0–1000 (default 100), `offset` → `skip`; `total` is
 *   Contentful's match count. Without `orderBy`, lists are ordered
 *   `-sys.updatedAt,sys.id`.
 * - **No answer throws `ContentfulApiError`** — a non-2xx response (401
 *   `AccessTokenInvalid`, 404 `NotFound` for a wrong space or environment,
 *   400 `InvalidQuery` for a filter on an unknown field, 429
 *   `RateLimitExceeded`), a network failure, a timeout or an unreadable body
 *   — carrying `status` and `code`, after reporting it through
 *   `trackBondFailure`. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500. Never treat it
 *   as "not found".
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
