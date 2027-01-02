/**
 * Reusable static-site build engine, config/URL normalization, feed/sitemap
 * emission, live-reload preview (`@molecule/api-static-site/dev`), optional
 * annotated publishing (`@molecule/api-static-site/annotated`), and conformance
 * fixtures (`@molecule/api-static-site/testing`).
 *
 * Composes `@molecule/api-static-verify` and `@molecule/api-sitemap-xml` behind
 * typed hooks with isolated per-build state. `./annotated` adds cached strict
 * summaries, chronology-preserving provenance, declared transcripts, and
 * margin-notes assets without coupling ordinary sites; `./testing` supplies
 * dependency-free fixtures and all 8 conformance checks.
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
 * - **Defaults & feeds:** `resolveSiteConfig()` reads `SITE_URL`/`BASE_PATH`/`POSTS_PER_PAGE=10`; `buildSite()` keeps order, drops drafts, emits `sitemap.xml`/`rss.xml`/`atom.xml`/`llms.txt`/`posts.json`/`.md`.
 * - **Dev & preview:** `startStaticDevServer()` (`liveReload: true`) vs `createStaticPreviewServer()` (`liveReload: false`); subpath `redirectRoot` 302s `/` to `${basePath}${query}` and 403s escapes.
 * - **Safety & isolation:** `publishStagedBuild()` runs atomic staging, rollback, and secret/link checks; `assertSafeOutDir()` blocks traversal; per-build state, Node-only.
 * - **URLs:** use `published.href(relPath)` for emitted files (`margin-notes.css`, `provenance.json`) and `withBase(routes.postPath(slug), site.basePath)` for HTML routes.
 * - **Conformance (`./testing`):** `createStaticSiteFixtureManager()` + `registerStaticSiteConformanceSuite()` run all 8 engine checks while isolating strict `localhostProsePolicy` and `publicationPolicies`.
 * - **Annotated (`./annotated`):** emits `<postDir>/{provenance.json,summaries.json,transcripts/*}`, unconditional `margin-notes.css`, conditional `margin-notes.js` (`layout.hasNotes === true`).
 * - **Annotated policy:** H2 grouping, `includeLead: true` (`'lead'`), `minWords: 40`, `maxWords: 25`, `maxCharacters: 160`, `'tldr'`; kinds `summary` (`follow`) + `provenance` (`follow`); summaries in `provenance.auxiliary`.
 *
 * @example
 * ```typescript
 * // Executable ./annotated subpath Quick Start with transcript session, fixtures, strict policy, and CSP asset tags:
 * import {
 *   createAnnotatedAssetTags,
 *   createFixtureSummarizer,
 *   createMemorySummaryCache,
 *   prepareAnnotatedDocument,
 * } from '@molecule/api-static-site/annotated'
 *
 * const cache = createMemorySummaryCache()
 * const summarizer = createFixtureSummarizer(
 *   ['Replicates write-ahead logs across zones for deterministic failover.'],
 *   { model: 'fixture-model-v1' },
 * )
 * const doc = await prepareAnnotatedDocument({
 *   markdown: '## Architecture\n\nStorage nodes replicate write-ahead logs across three zones for deterministic failover.',
 *   sessions: [
 *     {
 *       format: 'markdown',
 *       turns: [
 *         { role: 'user', text: 'Draft the architecture failover section.', files: [] },
 *         {
 *           role: 'assistant',
 *           model: 'fixture-model-v1',
 *           text: 'Storage nodes replicate write-ahead logs across three zones for deterministic failover.',
 *           files: [],
 *         },
 *       ],
 *     },
 *   ],
 *   cache,
 *   summarizers: [summarizer],
 *   sectionPolicy: { minWords: 10, maxWords: 25, maxCharacters: 160, maxAttempts: 3 },
 *   validateSummary: (text) => !text.includes('TBD'),
 *   failurePolicy: 'throw-on-provider-error',
 * })
 * const tags = createAnnotatedAssetTags({ basePath: '/' }, doc.layout.hasNotes)
 * console.log(doc.summaries.length, doc.provenance.auxiliary.length, Object.keys(doc.assets), tags.headStyles, doc.provenance.spans.length)
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './build.js'
export * from './config.js'
export * from './outputs.js'
export * from './types.js'
