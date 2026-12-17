/**
 * Sanity headless CMS provider for molecule.dev.
 *
 * @see https://www.sanity.io/docs/content-lake/http-query
 *
 * @example
 * ```typescript
 * import { getEntryBySlug, listEntries, requireProvider, setProvider } from '@molecule/api-cms'
 * import { provider } from '@molecule/api-cms-sanity'
 *
 * // Bond Sanity once at startup (reads SANITY_* on each request).
 * setProvider(provider)
 *
 * interface PostFields {
 *   title: string
 *   mainImage?: { asset?: { url: string; width?: number; height?: number } }
 * }
 *
 * // Published posts in the `news` category, newest first, 10 per page.
 * const page = await listEntries<PostFields>({
 *   contentType: 'post',
 *   filters: { 'category.slug.current': 'news' },
 *   orderBy: { field: 'publishedAt', direction: 'desc' },
 *   limit: 10,
 * })
 *
 * // One post by its slug (`slug.current`); `null` → answer 404.
 * const post = await getEntryBySlug<PostFields>('post', 'hello-world')
 * const imageUrl = post?.fields.mainImage?.asset?.url
 *
 * // One asset document by ID.
 * const asset = await requireProvider().getAsset?.('image-Tb9Ew8CXIwaY6R1kjMvI0uRR-2000x3000-jpg')
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Sanity HTTP Query API with the
 *   runtime's global `fetch`**: `GET
 *   https://<SANITY_PROJECT_ID>.apicdn.sanity.io/v<SANITY_API_VERSION>/data/query/<SANITY_DATASET>`
 *   (the live `api.sanity.io` host for `preview: true`), 10 s timeout,
 *   redirects refused. A query too long for a GET URL is POSTed instead.
 *   `SANITY_BASE_URL` replaces the host for both (a proxy or a test double).
 * - **GROQ injection is impossible by construction.** Content type, ID,
 *   slug, locale and every filter VALUE are bound as `$type`, `$id`,
 *   `$slug`, `$locale` and `$filter_<n>` parameters and sent as JSON data.
 *   Filter KEYS and `orderBy.field` are written into the query, so they must
 *   be plain field paths (letters, digits, `_`, dotted, e.g.
 *   `category.slug.current`) and throw a `TypeError` otherwise.
 * - **Published reads never return drafts**, even with a token: they send
 *   `perspective=published` (API versions before 2025-02-19 default to
 *   `raw`, which includes drafts) and also exclude `drafts.*` and
 *   `versions.*` IDs.
 * - **`preview: true` reads drafts** with the `drafts` perspective
 *   (`previewDrafts` before API version 2025-02-19) on the live API, and
 *   needs `SANITY_API_TOKEN` (a Viewer token). Without it the read throws a
 *   tagged 503 `config.notConfigured` error naming the variable rather than
 *   silently returning published content. A draft keeps its published `id`.
 * - **Configuration is lazy and env-driven**: `SANITY_PROJECT_ID` (required),
 *   `SANITY_DATASET` (default `production`), `SANITY_API_TOKEN` (optional;
 *   needed for private datasets), `SANITY_API_VERSION` (default `2025-01-01`,
 *   at least `2021-03-25`) and `SANITY_BASE_URL` are read on EACH request,
 *   never at import time. A missing project ID throws a tagged 503
 *   `config.notConfigured` error; a malformed setting throws the same tag
 *   naming the variable.
 * - **Entry mapping:** `id` = `_id`, `contentType` = `_type`, `slug` =
 *   `slug.current`, `locale` = `language`, `createdAt` / `updatedAt` =
 *   `_createdAt` / `_updatedAt`, and `fields` = every other document key.
 *   Sanity keeps no publish timestamp, so `publishedAt` is copied from a
 *   top-level `publishedAt` string field when the document has one (the
 *   starter schemas' convention). Use `createProvider({ slugField,
 *   localeField })` when your schema keeps them elsewhere.
 * - **Image and file references are resolved**: every `{ _type: 'reference',
 *   _ref: 'image-…' | 'file-…' }` inside `fields` is replaced with a
 *   `CmsAsset` (one extra query per read that has any), so an `image` field
 *   reads `fields.mainImage.asset.url`. References to other documents stay
 *   `{ _ref }` objects — read them with `getEntry()`.
 * - **`locale` filters** on the locale field (`language == $locale`); it does
 *   not translate field values.
 * - **No answer throws `SanityApiError`** — a non-2xx response (a 401 bad
 *   token, a 404 unknown project or dataset, a 400 query error), a network
 *   failure, a timeout or an unreadable body — carrying `status` and `code`,
 *   after reporting it through `trackBondFailure`. It is deliberately NOT
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500. Never treat it as "not found".
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './groq.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
