/**
 * Strapi headless CMS provider for molecule.dev.
 *
 * @see https://docs.strapi.io/cms/api/rest
 *
 * @example
 * ```typescript
 * import { getEntry, getEntryBySlug, listEntries, requireProvider, setProvider } from '@molecule/api-cms'
 * import type { CmsAsset } from '@molecule/api-cms'
 * import { provider } from '@molecule/api-cms-strapi'
 *
 * // Bond Strapi 5 once at startup (reads STRAPI_* on each request).
 * // A Strapi 4 server: setProvider(createProvider({ version: 4 })).
 * setProvider(provider)
 *
 * interface ArticleFields {
 *   title: string
 *   cover?: CmsAsset
 * }
 *
 * // Published articles in the `news` category, newest first, 10 per page.
 * // `contentType` is the plural API ID (the /api/articles endpoint).
 * const page = await listEntries<ArticleFields>({
 *   contentType: 'articles',
 *   locale: 'en',
 *   filters: { category: 'news' },
 *   orderBy: { field: 'publishedAt', direction: 'desc' },
 *   limit: 10,
 * })
 *
 * // One article by its `slug` attribute; `null` → answer 404.
 * const article = await getEntryBySlug<ArticleFields>('articles', 'hello-world', { locale: 'en' })
 * const coverUrl = article?.fields.cover?.url // populated media, already resolved
 *
 * // One article by its documentId — Strapi needs the content type for this too.
 * const same = await getEntry<ArticleFields>('a1b2c3d4e5f6g7h8i9j0k1l2', { contentType: 'articles' })
 *
 * // One media library file by its numeric ID.
 * const asset = await requireProvider().getAsset?.('42')
 * ```
 * @remarks
 * - **Zero dependencies — talks to Strapi with the runtime's global
 *   `fetch`**: the REST API at `<STRAPI_URL>/api/<content type>` and the
 *   upload plugin at `/api/upload/files`. 10 s timeout, redirects refused, the
 *   token in the `Authorization: Bearer` header (never the URL).
 *   `STRAPI_BASE_URL` replaces `<STRAPI_URL>/api` for API requests only: a
 *   private address of the same server (`http://strapi:1337/api` in Docker
 *   Compose), a custom REST prefix, a proxy or a test double.
 * - **Strapi 5 by default; `createProvider({ version: 4 })` for Strapi 4.**
 *   The version picks the ID filter (`documentId` on 5, the integer `id` on 4)
 *   and the draft parameter (`status=draft` on 5, `publicationState=preview`
 *   on 4). Both formats are read: Strapi 5's flat entries and Strapi 4's
 *   `{ id, attributes }` entries with `{ data: … }` relation and media
 *   wrappers, which are flattened so `fields` has the same shape on either
 *   version. An answer in the other version's format throws a
 *   `StrapiApiError` (`code: 'VersionMismatch'`) naming the option to change,
 *   never a silently wrong read.
 * - **`contentType` is the API ID in the URL**: the plural API ID of a
 *   collection type (`articles`, `blog-posts`) or a single type's API ID
 *   (`homepage`), kebab-case as Strapi requires. **`getEntry()` needs
 *   `options.contentType`** (Strapi has no endpoint that reads an entry of
 *   any type by ID) and throws a `TypeError` without it. A single type lists
 *   as its one entry (`total: 1`); an empty single type answers 404, which
 *   throws like a wrong content type would.
 * - **Configuration is lazy and env-driven**: `STRAPI_URL` (required, the
 *   public server address, also used for media URLs), `STRAPI_API_TOKEN`
 *   (optional for published reads the Public role allows, required for
 *   `preview: true`) and `STRAPI_BASE_URL` are read on EACH request, never at
 *   import time. URLs must be `https://`; `http://` is accepted only for a
 *   private-network host (localhost, a Docker or Kubernetes service name, a
 *   `.local` / `.internal` name, a 10.x / 172.16-31.x / 192.168.x address), so
 *   the token never crosses the internet in clear text. A missing value
 *   throws a tagged 503 `config.notConfigured` error naming the variable; a
 *   malformed one throws the same tag without echoing the value.
 * - **Filters become `filters[<field>][$eq]=<value>` parameters**; a dotted
 *   key filters through a relation or component
 *   (`author.name` → `filters[author][name][$eq]`). Values are URL-encoded
 *   data. Keys and `orderBy.field` must be attribute names (letters, digits,
 *   `_`, joined by `.`), so a key can never add an operator (`$ne`, `$or`), a
 *   nesting level or a parameter such as `populate`; names `Object.prototype`
 *   already has (`constructor`, `__proto__`) are refused too, because
 *   Strapi's query parser would drop the filter. Anything else throws a
 *   `TypeError`. Content type IDs are checked the same way before they become
 *   a path segment.
 * - **Entry mapping:** `id` = `documentId` (Strapi 5) or the integer `id` as
 *   a string (Strapi 4), `contentType` = the API ID you read from, `slug` =
 *   the `slug` attribute (`createProvider({ slugField })` to change it),
 *   `locale`, `createdAt`, `updatedAt` and `publishedAt` from the entry (a
 *   draft has no `publishedAt`). Every other attribute is in `fields`. A slug
 *   read whose match lacks the slug attribute throws (`SlugFieldMissing`):
 *   older Strapi drops a filter on an unknown attribute and would otherwise
 *   serve an unrelated entry.
 * - **Media is populated and resolved**: reads send `populate=*` (one level
 *   of relations, media, components and dynamic zones, like a Contentful
 *   include depth of 1), and every populated media file, single or multiple,
 *   becomes a `CmsAsset`: `id` (the file's integer ID, for `getAsset()`),
 *   `url` (a relative `/uploads/…` URL from Strapi's local storage is made
 *   absolute on `STRAPI_URL`), `title` (the file name), `mimeType`, `width`,
 *   `height` and `sizeBytes` (from Strapi's kilobytes, so rounded to 10
 *   bytes). Media nested deeper (inside a component's relation) is not
 *   populated. Populated relations stay as Strapi returns them (flattened on
 *   Strapi 4); read a related entry in full with `getEntry()`.
 * - **`getAsset(id)`** reads the media library (`/api/upload/files`) by the
 *   file's integer ID; give the token or role the Upload `find` permission.
 *   Any non-integer ID resolves `null` without a request.
 * - **Paging:** `limit` 0–1000 (default 100) and `offset` become
 *   `pagination[limit]` / `pagination[start]`; `total` is Strapi's match
 *   count. Strapi caps each page at its `api.rest.maxLimit` (100 by default):
 *   the result's `limit` is the size Strapi applied, so raise `maxLimit` in
 *   Strapi's `config/api` for larger pages. Without `orderBy`, lists are
 *   sorted `updatedAt:desc`, and every sort ends with `id:asc` so pages never
 *   overlap.
 * - **No answer throws `StrapiApiError`** — a non-2xx response (401/403 for a
 *   bad token or missing permission, 404 for an unknown content type or a
 *   wrong URL, 400 `ValidationError` for a filter or sort on an unknown
 *   attribute), a network failure, a timeout or an unreadable body —
 *   carrying `status` and `code` (Strapi's error name), after reporting it
 *   through `trackBondFailure`. It is deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500.
 *   Never treat it as "not found".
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
