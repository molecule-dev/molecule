/**
 * Reusable static-site build engine, config and URL normalization, feed and
 * sitemap emission, live-reload preview server (`@molecule/api-static-site/dev`),
 * optional annotated-document publishing (`@molecule/api-static-site/annotated`),
 * and reusable engine conformance/fixture helpers (`@molecule/api-static-site/testing`).
 *
 * Composes `@molecule/api-static-verify` (atomic staging, symlink-safe asset
 * copying, secret scanning, HTML/link verification, rollback swap) and
 * `@molecule/api-sitemap-xml` (per-build XML sitemap, RSS 2.0, and Atom feeds)
 * behind typed hooks with isolated per-build state. The `./annotated` subpath
 * promotes cached strict summaries, chronology-preserving text provenance,
 * root-contained declared transcripts, margin-notes layout/assets, and
 * deterministic test fixtures without adding hard dependencies to ordinary
 * static sites. The `./testing` subpath exports temporary fixture builders and
 * all 8 static-site engine conformance checks (with separate project-specific
 * publication policy assertions) with zero test-runner runtime dependency.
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
 * - **Defaults & feeds:** `resolveSiteConfig()` reads `SITE_URL`/`BASE_PATH`/`POSTS_PER_PAGE=10`; `buildSite()` keeps order, excludes drafts, emits `sitemap.xml`/`rss.xml`/`atom.xml`/`llms.txt`/`posts.json`/`.md`.
 * - **Dev & preview:** `startStaticDevServer()` (`liveReload: true`, `redirectRoot: true`) vs `createStaticPreviewServer()` (`liveReload: false`); subpath `redirectRoot` 302s `/` to `${basePath}${query}` and 403s escapes.
 * - **Safety & isolation:** `publishStagedBuild()` does atomic staging, rollback, and secret/link checks; `assertSafeOutDir()` blocks traversal; per-build state (no globals); server-only Node `fs`/`http`.
 * - **URLs (`withBase` vs `published.href`):** use `published.href(relPath)` for emitted files (`margin-notes.css`, `provenance.json`) and `withBase(routes.postPath(slug), site.basePath)` for HTML directory routes.
 * - **Testing conformance (`./testing`):** `createStaticSiteFixtureManager()` builds isolated temp fixtures; `registerStaticSiteConformanceSuite({ describe, it }, target)` runs all 8 engine checks against project `buildSite`/`loadPosts`/`routes`/`siteHooks` while keeping stricter `localhostProsePolicy` and `publicationPolicies` separate from engine safety defaults.
 * - **Annotated assets (`./annotated`):** emits `<postDir>/{provenance.json,summaries.json,transcripts/*}`, unconditional `margin-notes.css`, and conditional `margin-notes.js` (only when `layout.hasNotes === true`).
 * - **Annotated policy (`./annotated`):** H2 grouping, `includeLead: true` (headingless `'lead'`), `minWords: 40`, `maxWords: 25`, `maxCharacters: 160`, `'tldr'`; kinds `summary` (`follow`) + `provenance` (`tap`).
 * - **Annotated provenance & cache:** summaries stay in `provenance.auxiliary`; `sectionPolicy.focus` steers LLM + cache keys; test via `createFixtureSummarizer()` + `createMemorySummaryCache()`.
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
