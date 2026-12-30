/**
 * Reusable static-site build engine, config and URL normalization, feed and
 * sitemap emission, and live-reload preview server (`@molecule/api-static-site/dev`).
 *
 * Composes `@molecule/api-static-verify` (atomic staging, symlink-safe asset
 * copying, secret scanning, HTML/link verification, rollback swap) and
 * `@molecule/api-sitemap-xml` (per-build XML sitemap, RSS 2.0, and Atom feeds)
 * behind typed hooks with isolated per-build state.
 *
 * @example
 * ```typescript
 * import { buildSite, defineSiteHooks, resolveSiteConfig } from '@molecule/api-static-site'
 *
 * const hooks = defineSiteHooks({
 *   routes: { postPath: (slug) => `docs/${encodeURIComponent(slug)}/` },
 * })
 * const site = resolveSiteConfig({ rootDir: process.cwd(), title: 'Docs' })
 * const summary = await buildSite({
 *   site,
 *   hooks,
 *   loadPosts: () => [{ slug: 'intro', title: 'Intro', description: 'Start here.', tags: [] }],
 *   render: {
 *     homePage: () => '<!doctype html><html><body><h1>Docs</h1></body></html>',
 *     postPage: (_s, post) => `<!doctype html><html><body><h1>${post.title}</h1></body></html>`,
 *   },
 * })
 * console.log(summary.fileCount, summary.outDir)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Config and URL normalization:** `loadEnvFile(rootDir)` reads `.env`
 *   without overwriting existing keys. `normalizeBasePath()` and
 *   `resolveMountedDir()` are re-exported directly from
 *   `@molecule/api-static-verify` (canonical URL-encoded `/.../`, rejecting
 *   backslashes, control chars, malformed percent-encoding, and `.`/`..`
 *   traversal). `normalizeSiteUrl()` enforces `http:`/`https:` origins without
 *   credentials, queries, hashes, or subpaths. `withBase()` and `absoluteUrl()`
 *   compose normalized paths consistently across HTML, feeds, and sitemaps.
 * - **Isolated per-build state:** `buildSite()` and all output helpers
 *   (`buildSitemapXml`, `buildRssXml`, `buildAtomXml`, `buildLlmsTxt`,
 *   `buildPostsJson`, `collectTags`, `paginate`) allocate fresh state and a
 *   fresh `@molecule/api-sitemap-xml` provider per build (zero global mutable
 *   maps), making concurrent builds and watch rebuilds deterministic.
 * - **Draft exclusion and typed hooks:** items with `draft: true` are excluded
 *   both before and after `hooks.enrichPosts` unless `includeDrafts: true` is
 *   passed explicitly. `BuildSiteHooks` (`routes`, `enrichPosts`, `renderPost`,
 *   `extraFiles`, `watchDirs`, `validateDist`) merge via `mergeBuildSiteHooks()`
 *   so project defaults and per-call overrides compose cleanly. All standard
 *   page renderers and feed/index outputs are optional so documentation and
 *   custom static sites omit unused blog routes cleanly.
 * - **Atomic staging, collision detection, and rollback:** delegates staging,
 *   symlink rejection, duplicate output path collision checks, secret scanning,
 *   HTML link/asset verification, and rollback-safe swap to `publishStagedBuild()`
 *   in `@molecule/api-static-verify`. Failed `validateDist`, broken links, or
 *   swap failures leave the prior `outDir` intact and remove `.dist-staging-*`.
 * - **Dev preview server (`@molecule/api-static-site/dev`):**
 *   `createStaticPreviewServer()` and `startStaticDevServer()` bind `127.0.0.1`
 *   by default, enforce lexical plus realpath/symlink path-traversal rejection
 *   (`403`), retry transient filesystem errors during atomic swaps (`503` with
 *   `Retry-After: 1` if still rebuilding), coalesce rapid file edits via
 *   debounced serialized `createRebuildQueue()`, isolate SSE live-reload client
 *   sets per server instance, and drain in-flight builds cleanly on
 *   `SIGTERM`/`SIGINT`.
 * - **Server-only runtime:** uses Node `fs`/`http` and throws in browser bundles.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './build.js'
export * from './config.js'
export * from './outputs.js'
export * from './types.js'
