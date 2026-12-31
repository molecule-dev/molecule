/**
 * Static site output verification, safe public asset copying, atomic staging with rollback,
 * and reusable publication assertions for Node static generators.
 *
 * `@molecule/api-static-verify` separates project-specific rendering and route policy from
 * publication safety:
 *
 * 1. **Staged publishing (`publishStagedBuild`, `copyPublicDirSafely`, `writeTextFile`, `swapStagedDirectory`)**:
 *    builds into a sibling temporary directory, rejects symlinks and path traversal, catches
 *    duplicate output collisions, runs custom `validateDist` hooks before mandatory verification,
 *    and swaps into `outDir` with automatic backup rollback on failure.
 * 2. **Output verification (`verifyStagedOutput`)**:
 *    scans every staged path and file (including binary extensions and siblings outside a mounted
 *    subpath) for configured environment secrets with redacted diagnostics, rejects empty HTML,
 *    rejects local/loopback deployment URLs (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`) inside
 *    parsed HTML deployment attributes (`href`, `src`, `action`, `canonical`, `og:url`, etc.)
 *    without flagging authored prose, code snippets, or published transcripts, and checks local
 *    links, `#fragments`, `<base href>`, assets, `srcset`, embedded resources, and mounted
 *    `basePath` URL ownership.
 * 3. **Reusable publication assertions (`assertPublishedSite`, `assertPublishedLinks`,
 *    `assertNoLocalDeploymentUrls`, `assertMountedAssets`, `assertOutputOwnership`,
 *    `assertDraftsExcluded`, `snapshotSourceFiles`, `assertSourceFilesUnchanged`)**:
 *    ready-made assertions for static-site build scripts and test suites.
 *
 * @example Atomic build, verification, and publication assertions
 * ```ts
 * import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
 * import { tmpdir } from 'node:os'
 * import { join } from 'node:path'
 *
 * import {
 *   assertPublishedSite,
 *   publishStagedBuild,
 *   snapshotSourceFiles,
 * } from '@molecule/api-static-verify'
 *
 * const root = await mkdtemp(join(tmpdir(), 'static-verify-demo-'))
 * const publicDir = join(root, 'public')
 * const outDir = join(root, 'dist')
 * await mkdir(publicDir, { recursive: true })
 * await writeFile(join(publicDir, 'site.css'), 'body { margin: 0; }\n')
 *
 * const before = await snapshotSourceFiles(publicDir)
 *
 * const result = await publishStagedBuild({
 *   outDir,
 *   basePath: '/docs/',
 *   siteUrl: 'https://example.com',
 *   mountBasePath: true,
 *   build: async (ctx) => {
 *     await ctx.copyPublicDir(publicDir)
 *     await ctx.writeTextFile(
 *       'index.html',
 *       '<!doctype html><html><head><link rel="stylesheet" href="/docs/site.css" /></head>' +
 *         '<body><h1 id="intro">Docs</h1><a href="#intro">Top</a></body></html>',
 *     )
 *   },
 * })
 *
 * await assertPublishedSite(result.outDir, {
 *   basePath: '/docs/',
 *   siteUrl: 'https://example.com',
 *   mountBasePath: true,
 *   requiredFiles: ['index.html', 'site.css'],
 *   draftSlugs: ['unpublished-draft'],
 *   sourceSnapshot: before,
 * })
 *
 * await rm(root, { recursive: true, force: true })
 * ```
 *
 * @remarks
 * - Ordering in `publishStagedBuild` is fixed: `build -> validateDist -> verifyStagedOutput -> atomic swap -> rollback on failure`.
 * - Secret scanning runs before HTML/URL diagnostics and redacts secret values, embedded URL
 *   credentials, query strings, sensitive path segments, and sensitive fragments from thrown errors.
 * - Mounted URL ownership distinguishes navigation anchors (`<a>`, `<area>`) from embedded
 *   resources (`<iframe>`, `<object>`) and assets (`<img>`, `<script>`, `<link>`, media): explicit
 *   same-origin absolute `http(s)` anchors outside `basePath` are allowed as parent-domain
 *   navigation, while root-relative links, traversal escapes, and same-origin embedded resources
 *   or assets outside `basePath` fail verification.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './html.js'
export * from './paths.js'
export * from './publish-assertions.js'
export * from './secret-scan.js'
export * from './staging.js'
export * from './types.js'
export * from './verify.js'
