/**
 * Reusable static-site build engine, config/URL normalization, and feed/sitemap
 * emission (`buildSite`, `defineSiteHooks`, `composeBuildSiteHooks`,
 * `resolveSiteConfig`).
 *
 * Subpaths own operational detail:
 * - `@molecule/api-static-site/dev`: `startStaticDevServer`, `createStaticPreviewServer`
 * - `@molecule/api-static-site/annotated`: `createAnnotatedSiteHooks`, `prepareAnnotatedDocument`, `resolveAnnotatedPageRender`
 * - `@molecule/api-static-site/testing`: `createStaticSiteFixtureManager`, `registerStaticSiteConformanceSuite`, `assertAnnotatedSummaryCacheRoundtrip`
 *
 * @example
 * ```typescript
 * import { buildSite, defineSiteHooks, resolveSiteConfig, withBase } from '@molecule/api-static-site'
 *
 * const hooks = defineSiteHooks({
 *   routes: { postPath: (slug) => `docs/${encodeURIComponent(slug)}/` },
 *   extraFiles: () => ({ 'site.css': 'body{margin:0}\n' }),
 * })
 * const site = resolveSiteConfig({ rootDir: process.cwd(), title: 'Docs' })
 * const summary = await buildSite({
 *   site,
 *   hooks,
 *   loadPosts: () => [{ slug: 'intro', title: 'Intro', description: 'Start.', tags: [] }],
 *   render: {
 *     homePage: (s, ps, _p, _t, r, pub) =>
 *       `<link rel="stylesheet" href="${pub?.href('site.css') ?? ''}" /><a href="${withBase(r.postPath(ps[0]!.slug), s.basePath)}">Intro</a>`,
 *     postPage: (_s, post) => `<!doctype html><html><body><h1>${post.title}</h1></body></html>`,
 *   },
 * })
 * console.log(summary.fileCount, summary.outDir)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Lifecycle & links:** `buildSite()` drops drafts, chains `enrichPosts` left-to-right, stages `publicDir`/`.md`/`extraFiles` (later writers win in composed `extraFiles`; cross-stage collisions throw), renders HTML with `published.href()` for files and `withBase(routes.postPath(slug), site.basePath)` for routes, emits feeds/sitemap/`llms.txt`/`posts.json`, validates, swaps `outDir`.
 * - **Config, dev & safety:** `resolveSiteConfig()` reads `SITE_URL`/`BASE_PATH`/`POSTS_PER_PAGE=10`; `assertSafeOutDir()` blocks traversal; Node-only. `./dev`: `startStaticDevServer()` (`liveReload: true`), `createStaticPreviewServer()` (`liveReload: false`), subpath `redirectRoot` 302.
 * - **Subpaths:** `./annotated` (`createAnnotatedSiteHooks`, `resolveAnnotatedPageRender`) defaults H2/`minWords: 40`/`includeLead: true` (generated `10`/`false`), `summary` (`defaultOn: true`) + `provenance` (`defaultOn: false`), both `panel: 'follow'` (tap via `presentation.kinds`); `./testing` checks conformance/cache.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './build.js'
export * from './config.js'
export * from './outputs.js'
export * from './types.js'
