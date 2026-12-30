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
 * - **Config defaults, routes, and ordering:** `resolveSiteConfig()` defaults
 *   `siteUrl` to `SITE_URL` (`'https://example.com'`), `basePath` to `BASE_PATH`
 *   (`'/'`), `mountBasePath` to `MOUNT_BASE_PATH === '1' || 'true'` (`false`),
 *   `postsPerPage` to `POSTS_PER_PAGE` (`10`, floored >= 1), and directories to
 *   `posts`, `public`, and `dist` under `rootDir`. `DEFAULT_SITE_ROUTES` maps
 *   `postPath` to `posts/<slug>/`, `postMarkdownPath` to `posts/<slug>.md`, and
 *   `tagPath` to `tags/<tag>/` (URL-encoded). `buildSite()` preserves the exact
 *   post order returned by `loadPosts()` / `hooks.enrichPosts()` without
 *   re-sorting (sort in `loadPosts` if newest-first is desired), passes
 *   `{ newer: posts[i - 1], older: posts[i + 1] }` neighbors to `postPage`,
 *   paginates to `index.html` and `page/<N>/index.html`, emits raw Markdown
 *   copies whenever `post.rawMarkdown !== undefined` (unless
 *   `emitMarkdownCopies: false` or `outputs.markdownCopies: false`), and emits
 *   `sitemap.xml`, `rss.xml`, `atom.xml`, `llms.txt`, and `posts.json` unless
 *   explicitly set to `false` in `outputs`.
 * - **Config, output path safety, and URL normalization:** `resolveSiteConfig()`
 *   and `buildSite()` load `.env` into one isolated merged environment map
 *   (never mutating `process.env`) and pass that same map into secret
 *   verification. Relative `postsDir`, `publicDir`, and `outDir` overrides
 *   resolve against `rootDir`, and `assertSafeOutDir()` rejects canonical
 *   output paths (including symlink aliases) that equal or contain `rootDir`,
 *   overlap `postsDir`, `publicDir`, `src`, `.git`, or `node_modules`, or
 *   target an existing non-directory file; `buildSite()` freezes `site` before
 *   running hooks and re-validates `outDir` before publication. `normalizeBasePath()`
 *   and `resolveMountedDir()` are re-exported directly from
 *   `@molecule/api-static-verify` (canonical URL-encoded `/.../`, rejecting
 *   backslashes, control chars, malformed percent-encoding, and `.`/`..`
 *   traversal). `normalizeSiteUrl()` enforces `http:`/`https:` origins without
 *   credentials, queries, hashes, or subpaths. `withBase()` and `absoluteUrl()`
 *   compose normalized paths consistently across HTML, feeds, and sitemaps.
 * - **Isolated per-build state and RFC 4287 feeds:** `buildSite()` and all
 *   output helpers (`buildSitemapXml`, `buildRssXml`, `buildAtomXml`,
 *   `buildLlmsTxt`, `buildPostsJson`, `collectTags`, `paginate`) allocate fresh
 *   state and a fresh `@molecule/api-sitemap-xml` provider per build (zero
 *   global mutable maps). `buildAtomXml()` always emits compliant
 *   `<author><name>` metadata and RFC 3339 `<updated>` timestamps with strict
 *   calendar-date validation. `llms.txt` derives Markdown and HTML links
 *   strictly from pages and Markdown copies actually emitted.
 * - **Draft exclusion and typed hooks:** items with `draft: true` are excluded
 *   both before and after `hooks.enrichPosts` unless `includeDrafts: true` is
 *   passed explicitly. `BuildSiteHooks` (`routes`, `enrichPosts`, `renderPost`,
 *   `extraFiles`, `watchDirs`, `validateDist`) merge via `mergeBuildSiteHooks()`
 *   and support both synchronous and asynchronous `render.postPage` renderers
 *   through promise-aware `defaultRender()`. All standard page renderers and
 *   feed/index outputs are optional so documentation and custom static sites
 *   omit unused blog routes cleanly.
 * - **Atomic staging, collision detection, and rollback:** delegates staging,
 *   symlink rejection, duplicate output path collision checks, secret scanning,
 *   HTML link/asset verification, and rollback-safe swap to `publishStagedBuild()`
 *   in `@molecule/api-static-verify`. Failed `validateDist`, broken links, or
 *   swap failures leave the prior `outDir` intact and remove `.dist-staging-*`.
 * - **Dev preview server (`@molecule/api-static-site/dev`):**
 *   `createStaticPreviewServer()` and `startStaticDevServer()` bind `127.0.0.1`
 *   by default (`startStaticDevServer()` defaults `port` to
 *   `Number(process.env.PORT ?? 4173) || 4173`, `watch: true`,
 *   `watchDirs: [site.postsDir, site.publicDir]`, `debounceMs: 120`, and
 *   `liveReload: true` at `<basePath>__molecule_reload`), enforce lexical plus
 *   realpath/symlink path-traversal rejection (`403`), retry transient
 *   filesystem errors during atomic swaps (`503` with `Retry-After: 1` if
 *   still rebuilding), coalesce rapid file edits via debounced serialized
 *   `createRebuildQueue()`, isolate SSE live-reload client sets per server
 *   instance, and drain in-flight builds cleanly on `SIGTERM`/`SIGINT`.
 * - **Server-only runtime:** uses Node `fs`/`http` and throws in browser bundles.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './build.js'
export * from './config.js'
export * from './outputs.js'
export * from './types.js'
