/**
 * XML sitemap, RSS, and Atom feed provider for molecule.dev.
 *
 * Implements the `SitemapProvider` interface using zero-dependency XML string
 * generation. Produces valid XML sitemaps (with image and alternate language
 * support), sitemap indexes, RSS 2.0 feeds, and Atom feeds.
 *
 * @example
 * ```typescript
 * import { setProvider, addUrl, generate, rss } from '@molecule/api-sitemap'
 * import { provider } from '@molecule/api-sitemap-xml'
 *
 * setProvider(provider)
 *
 * addUrl({ loc: 'https://example.com/', changefreq: 'daily', priority: 1.0 })
 * const xml = await generate()
 *
 * const feed = await rss({
 *   title: 'My Blog',
 *   description: 'Latest posts',
 *   link: 'https://example.com',
 *   lastBuildDate: '2026-03-28T12:00:00Z',
 *   items: [],
 * })
 * ```
 *
 * @remarks
 * - **Deterministic output:** Sitemap, RSS, and Atom generation is deterministic
 *   and emits timestamps (`lastmod`, `pubDate`, `lastBuildDate`, `updated`) only
 *   when explicitly passed by the caller. It never synthesizes current wall-clock
 *   time, so repeated runs with the same inputs produce byte-identical XML.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
export * from './xml.js'
