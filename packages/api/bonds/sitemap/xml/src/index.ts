/**
 * XML sitemap, RSS, and Atom feed provider for molecule.dev.
 *
 * Implements the `SitemapProvider` interface (`@molecule/api-sitemap`) using
 * zero-dependency XML string generation. Produces XML sitemaps (with optional
 * `xhtml:link` alternates and `image:image` entries), sitemap indexes, RSS 2.0
 * feeds, and Atom feeds.
 *
 * @example
 * ```typescript
 * import { addUrl, generate, rss, setProvider } from '@molecule/api-sitemap'
 * import { createProvider, provider } from '@molecule/api-sitemap-xml'
 *
 * setProvider(provider)
 *
 * addUrl({ loc: 'https://example.com/', changefreq: 'daily', priority: 1.0 })
 * const xml = await generate() // drains accumulated URLs after rendering
 *
 * const prettyProvider = createProvider({ pretty: true, xslUrl: '/sitemap.xsl' })
 * const feed = await prettyProvider.rss({
 *   title: 'My Blog',
 *   description: 'Latest posts',
 *   link: 'https://example.com',
 *   lastBuildDate: '2026-03-28T12:00:00Z',
 *   items: [],
 * })
 * ```
 *
 * @remarks
 * - **Deterministic output:** `generate()`, `generateIndex()`, `rss()`, and
 *   `atom()` never synthesize current wall-clock time. Timestamps (`lastmod`,
 *   `pubDate`, `lastBuildDate`, `updated`) are emitted only when explicitly
 *   passed by the caller, so repeated runs with the same inputs produce
 *   byte-identical XML. `createProvider({ pretty?, xslUrl? })` defaults to
 *   compact output (`pretty: false`, no stylesheet); `provider` is
 *   `createProvider()`.
 * - **Strict RFC-822 date handling (`toRFC822`, used for RSS `pubDate` and `lastBuildDate`):**
 *   Accepts valid `Date` instances (formatted via `toUTCString()`), date-only
 *   `YYYY-MM-DD` strings (interpreted as UTC midnight), and datetime strings
 *   with an explicit timezone (`Z`, `±HH:MM`, `±HHMM`, `GMT`, `UTC`, `UT`,
 *   `EST`, `EDT`, `CST`, `CDT`, `MST`, `MDT`, `PST`, `PDT`). Throws
 *   `RangeError` on invalid `Date` (`NaN`), empty or unparseable strings, and
 *   datetime strings that include a time component without an explicit timezone
 *   (e.g. `'2026-05-13T10:00:00'`), preventing `"Invalid Date"` or host-local
 *   timezone drift. Sitemap `lastmod` and Atom `updated` use `toISODate()`,
 *   which serializes `Date` via `toISOString()` and passes strings through unchanged.
 * - **URL accumulation and reset (`generate()` resets; there is no `clear()` method):**
 *   `addUrl(url)` appends to an in-memory per-provider array, and `generate()`
 *   **automatically resets (drains) that array to empty** after building the
 *   `<urlset>` XML. There is no `clear()` method on `SitemapProvider`: a second
 *   `generate()` without new `addUrl()` calls produces an empty `<urlset>`.
 *   Use `createProvider()` rather than the shared `provider` singleton whenever
 *   multiple sitemap builds can run concurrently. `generateIndex()`, `rss()`,
 *   and `atom()` are stateless and do not read or clear accumulated URLs.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
export * from './xml.js'
