/**
 * Reusable static-site build engine, config and URL normalization, feed and
 * sitemap emission, live-reload preview server (`@molecule/api-static-site/dev`),
 * and optional annotated-document publishing (`@molecule/api-static-site/annotated`).
 *
 * Composes `@molecule/api-static-verify` (atomic staging, symlink-safe asset
 * copying, secret scanning, HTML/link verification, rollback swap) and
 * `@molecule/api-sitemap-xml` (per-build XML sitemap, RSS 2.0, and Atom feeds)
 * behind typed hooks with isolated per-build state. The `./annotated` subpath
 * promotes cached strict summaries, chronology-preserving text provenance,
 * root-contained declared transcripts, margin-notes layout/assets, and
 * deterministic test fixtures without adding hard dependencies to ordinary
 * static sites.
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
 * - **Defaults:** `resolveSiteConfig()`: SITE_URL, BASE_PATH, MOUNT_BASE_PATH,
 *   POSTS_PER_PAGE=10, posts/public/dist; `DEFAULT_SITE_ROUTES`:
 *   posts/<slug>/, posts/<slug>.md, tags/<tag>/.
 * - **Build:** `buildSite()` keeps order (no auto-sort), neighbors, pagination,
 *   draft exclusion; emits sitemap.xml, rss.xml, atom.xml, llms.txt,
 *   posts.json, raw `.md`.
 * - **Dev:** `startStaticDevServer()` (127.0.0.1, PORT 4173, 0 ephemeral,
 *   `watchDirs`, `liveReload: true`, `redirectRoot: true`) vs
 *   `createStaticPreviewServer()` (`liveReload: false`, `redirectRoot: true`
 *   default). When `basePath` is a subpath (for example `'/blog/'`),
 *   `redirectRoot: true` redirects `GET`/`HEAD /` with `302` to
 *   `${basePath}${query}` while keeping `/other/` as `404`, non-`GET`/`HEAD` on
 *   `/` as `404`, missing pages under `basePath` as custom `404.html`, and
 *   traversal/symlink escapes as `403` (pass `redirectRoot: false` to return
 *   `404` on `'/'`).
 * - **Safety:** atomic staging, rollback, secret/link checks via
 *   `publishStagedBuild()`; `assertSafeOutDir()` + lexical/realpath
 *   traversal/symlink `403`.
 * - **Isolation:** per-build state, `.env` map, and SSE sets (no globals);
 *   server-only Node `fs`/`http` (throws in browsers).
 * - **URLs, feeds, hooks, and reload:** `normalizeBasePath()` and
 *   `resolveMountedDir()` come from `@molecule/api-static-verify`;
 *   `normalizeSiteUrl()` enforces `http:`/`https:` origins without credentials,
 *   queries, hashes, or subpaths; `withBase()` and `absoluteUrl()` compose
 *   normalized paths across HTML, RFC 4287 Atom feeds, RSS, and sitemaps.
 *   `BuildSiteHooks` (`routes`, `enrichPosts`, `renderPost`, `extraFiles`,
 *   `watchDirs`, `validateDist`) merge via `mergeBuildSiteHooks()` with
 *   promise-aware `defaultRender()`. The dev server retries atomic-swap reads
 *   (`503` with `Retry-After: 1`), coalesces edits in `createRebuildQueue()`,
 *   and drains in-flight builds on `SIGTERM`/`SIGINT`.
 * - **Annotated publishing (`@molecule/api-static-site/annotated`):**
 *   `prepareAnnotatedDocument()` and `createAnnotatedSiteHooks()` accept real
 *   `AISummarizationProvider` and `SummaryCache` instances with zero casts
 *   while keeping `@molecule/api-static-site` free of hard AI dependencies.
 *   `groupBlocksIntoSections()` and `summarizeDocumentSections()` expose
 *   authoritative section counts, `headingId`, `wordCount`, and `eligible`
 *   summary status; provenance margin notes deduplicate across the whole
 *   document by exact `(model, prompt)` tuple without putting raw prompts in
 *   DOM IDs. Use `sectionPolicy.focus` for active summary steering that
 *   participates in cache keys; `summaryPrompt` records provenance metadata
 *   for newly generated summaries while cached rows retain the original
 *   `prompt` and `model` that produced them.
 *
 * @example
 * ```typescript
 * // Zero-cast annotated static site with cached strict summaries and margin notes:
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 * import {
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 * } from '@molecule/api-ai-summarization-llm'
 * import {
 *   createAnnotatedSiteHooks,
 *   prepareAnnotatedDocument,
 * } from '@molecule/api-static-site/annotated'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const summarizers = apiKey ? [createSummarizer({ aiProvider: createOpenai({ apiKey }) })] : []
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const prepared = await prepareAnnotatedDocument({
 *   markdown: '## Overview\n\nDetailed prose covering architecture and consistency guarantees.',
 *   cache,
 *   summarizers,
 *   sectionPolicy: { minWords: 10, focus: 'architecture guarantees' },
 *   summaryPrompt: 'section-tldr-v1',
 * })
 * const hooks = createAnnotatedSiteHooks({ cache, summarizers, summaryPrompt: 'section-tldr-v1' })
 * console.log(prepared.sectionSummary, Boolean(hooks.enrichPosts))
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './build.js'
export * from './config.js'
export * from './outputs.js'
export * from './types.js'
