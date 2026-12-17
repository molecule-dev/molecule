/**
 * Headless CMS core interface for molecule.dev.
 *
 * Defines the standard interface for reading content from a headless CMS
 * (Sanity, Contentful, …): entries by ID, entries by slug, filtered and
 * paged lists, and media assets, all in one provider-neutral shape. Bond a
 * concrete provider such as `@molecule/api-cms-sanity` or
 * `@molecule/api-cms-contentful` with `setProvider()`, then read through
 * `getEntry()`, `getEntryBySlug()` and `listEntries()`.
 *
 * @example
 * ```typescript
 * import { getEntryBySlug, listEntries, requireProvider, setProvider } from '@molecule/api-cms'
 * import { provider } from '@molecule/api-cms-contentful'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * interface PostFields {
 *   title: string
 *   body: string
 * }
 *
 * // A blog index: the newest 10 posts, with the total for a pager.
 * const page = await listEntries<PostFields>({
 *   contentType: 'post',
 *   locale: 'en-US',
 *   filters: { category: 'news' },
 *   orderBy: { field: 'publishDate', direction: 'desc' },
 *   limit: 10,
 *   offset: 0,
 * })
 * const pageCount = Math.ceil((page.total ?? page.items.length) / 10)
 *
 * // A post page: `null` means no such post — answer 404.
 * const post = await getEntryBySlug<PostFields>('post', 'hello-world', { locale: 'en-US' })
 * if (!post) {
 *   throw Object.assign(new Error('Post not found.'), { statusCode: 404 })
 * }
 *
 * // Assets are optional per provider: check before calling.
 * const cms = requireProvider()
 * const hero = cms.getAsset ? await cms.getAsset('asset-id') : null
 * ```
 * @remarks
 * - **Server-side only.** The bond holds the CMS read token. Read content in
 *   an API route or a build step and send the result to the client; never
 *   import this package from client code.
 * - **Missing content resolves `null`; a broken CMS throws.** `getEntry()`
 *   and `getEntryBySlug()` resolve `null`, and `listEntries()` resolves an
 *   empty page, when nothing matches — answer 404 or render an empty list.
 *   They THROW only when the CMS could not answer: no provider bonded, a
 *   missing or malformed setting (a tagged 503 `config.notConfigured` error
 *   naming the variable), an invalid query option, or a failing or
 *   unreachable API. Never turn a thrown error into "not found".
 * - **`preview: true` returns unpublished drafts.** It uses the provider's
 *   preview credential and throws a `config.notConfigured` error when that is
 *   not set. Enable it only for signed-in editors or a request that carries
 *   your own secret preview token — never from a query parameter any visitor
 *   can add, or drafts leak to the public.
 * - **`fields` is typed but not validated.** `getEntry<PostFields>()` only
 *   tells TypeScript what you expect; the CMS schema decides what arrives.
 *   Check the fields a page depends on and handle absent optional ones.
 * - **Filters are equality only, and keys must be field names.** Each
 *   `filters` key is a field (dotted paths like `author.name` allowed; letters,
 *   digits and `_` only) and each value must equal it. Values are always sent
 *   as data, so passing user input as a VALUE is safe; never build a filter
 *   KEY or `orderBy.field` from user input — an invalid key throws.
 * - **Paging:** `limit` is `0`–`1000` and defaults to `100`; use `offset`
 *   with `total` to build a pager. A list never spans more than one content
 *   type. Without `orderBy`, entries come most recently updated first.
 *   Results with equal sort values are ordered by entry ID, so pages do not
 *   overlap.
 * - **`locale`:** Contentful localizes field values to that locale; Sanity
 *   has no built-in locale and filters on the document's locale field
 *   (`language` by default, the document-internationalization convention).
 * - **Linked assets arrive resolved.** An asset reference inside `fields`
 *   (a Contentful asset link, a Sanity `image`/`file` asset reference) is
 *   replaced with a `CmsAsset` (`url`, `title`, `mimeType`, `width`, …) when
 *   the provider returns or can look up that asset; a reference it cannot
 *   resolve keeps the provider's own reference shape. References to other
 *   ENTRIES are not resolved: read them with `getEntry()`.
 * - **Cache what you read.** CMS APIs are rate-limited and add latency to
 *   every page view; cache rendered pages or responses and refresh them on a
 *   timer or the CMS's publish webhook.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
