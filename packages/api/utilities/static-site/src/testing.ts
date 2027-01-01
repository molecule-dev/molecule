/**
 * Reusable fixture construction, 8 static-site engine conformance checks, and
 * separate project publication-policy assertions for `@molecule/api-static-site/testing`.
 *
 * Framework-free and dependency-free: every check function throws standard
 * `AssertionError` instances and {@link registerStaticSiteConformanceSuite}
 * accepts any `{ describe, it, afterEach? }` test runner (Vitest, `node:test`,
 * Jest). Projects wire their own `buildSite`, `loadPosts`, `routes`, and
 * `siteHooks` into the shared conformance suite without duplicating 20 KB of
 * boilerplate tests or weakening engine safety checks when adding stricter
 * project-specific publication rules.
 *
 * ### Key Contracts
 *
 * - **Reusable fixtures (`createStaticSiteFixtureManager`, `createStaticSiteFixture`):** creates isolated temp directories (`root`, `postsDir`, `publicDir`, `outDir`) seeded with default public assets (`site.css`), `writePost`/`writePublic`/`writeFile` helpers, and deterministic `cleanup()`.
 * - **8 conformance groups (`registerStaticSiteConformanceSuite`, `createStaticSiteConformanceChecks`):** verifies HTML/feed/sitemap/`llms.txt`/`posts.json` emission and draft exclusion, mounted subpath output and concurrent `loadPosts` `basePath` isolation, broken asset/link and secret-leak rejection, mounted subtree URL ownership across anchors and embedded tags, front-matter calendar date validation, localhost prose vs deployment-URL policy, Markdown XSS sanitization and XML feed escaping, and metadata/tag/empty-body validation plus offline seeded-cache hook composition.
 * - **Separate project publication policies (`localhostProsePolicy`, `publicationPolicies`):** projects with stricter publication rules (such as a custom `validateDist` hook forbidding `localhost`/loopback mentions even in technical prose or feeds) configure `localhostProsePolicy: { mode: 'forbid', rejectError: /Loopback hostname/i }` or `publicationPolicies` separately without weakening engine safety coverage.
 *
 * @example
 * ```typescript
 * import { afterEach, describe, it } from 'vitest'
 * import {
 *   createStaticSiteFixtureManager,
 *   registerStaticSiteConformanceSuite,
 * } from '@molecule/api-static-site/testing'
 *
 * const fixtures = createStaticSiteFixtureManager({ prefix: 'my-site-test-' })
 * afterEach(() => fixtures.cleanup())
 * // Pass your project's buildSite, loadPosts, routes, and siteHooks.
 * // If project validateDist bans localhost/loopback mentions in prose, set:
 * // localhostProsePolicy: { mode: 'forbid', rejectError: /Loopback hostname/i }
 * export { fixtures, registerStaticSiteConformanceSuite }
 * ```
 *
 * @module
 */

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import './browser-guard.js'

import { composeBuildSiteHooks, defineSiteHooks as engineDefineSiteHooks } from './build.js'
import {
  absoluteUrl as engineAbsoluteUrl,
  DEFAULT_SITE_ROUTES,
  normalizeBasePath as engineNormalizeBasePath,
  resolveMountedDir,
  withBase as engineWithBase,
} from './config.js'
import type {
  BuildSiteHooks,
  BuildSummary,
  SiteConfigOverrides,
  SiteRoutePolicy,
  StaticSitePost,
} from './types.js'

const DEFAULT_FIXTURE_PUBLIC_FILES: Readonly<Record<string, string>> = {
  'site.css': 'body { margin: 0; }\n',
}

/** Isolated temporary static-site fixture directory with file-writing helpers. */
export interface StaticSiteFixture {
  /** Temporary project root directory. */
  root: string
  /** Temporary Markdown posts directory (`<root>/posts`). */
  postsDir: string
  /** Temporary public static assets directory (`<root>/public`). */
  publicDir: string
  /** Default output directory (`<root>/dist`). */
  outDir: string
  /** Write a file relative to `root`, creating parent directories automatically. */
  writeFile: (relPath: string, content: string | Uint8Array) => string
  /** Write a post file relative to `postsDir`, creating parent directories automatically. */
  writePost: (name: string, content: string) => string
  /** Write a static asset relative to `publicDir`, creating parent directories automatically. */
  writePublic: (name: string, content: string | Uint8Array) => string
  /** Remove this fixture's temporary directory immediately. */
  cleanup: () => void
}

/** Options for {@link createStaticSiteFixture} and {@link createStaticSiteFixtureManager}. */
export interface StaticSiteFixtureOptions {
  /** Temporary directory name prefix (defaults to `'static-site-test-'`). */
  prefix?: string
  /** Default files written into `publicDir` (defaults to `{ 'site.css': 'body { margin: 0; }\n' }`). */
  publicFiles?: Readonly<Record<string, string | Uint8Array>>
  /** Optional extra files written relative to `root`. */
  extraFiles?: Readonly<Record<string, string | Uint8Array>>
}

/** Tracked fixture factory that cleans up all created temp directories in one call. */
export interface StaticSiteFixtureManager {
  /** Create a tracked temporary fixture populated with `posts` and configured `publicFiles`. */
  create: (
    posts?: Readonly<Record<string, string>>,
    options?: Omit<StaticSiteFixtureOptions, 'prefix'>,
  ) => StaticSiteFixture
  /** Remove every temporary directory created since the previous cleanup. */
  cleanup: () => void
}

/** Content loader options exercised by the static-site conformance suite. */
export interface StaticSiteConformanceLoadOptions {
  basePath?: string
  strict?: boolean
  requiredFields?: readonly string[]
  requireDescription?: boolean
  requireTags?: boolean
  requireBody?: boolean
}

/** Structural test-runner adapter compatible with Vitest, Jest, and `node:test`. */
export interface StaticSiteConformanceRunner {
  describe: (name: string, fn: () => void) => void
  it: (name: string, fn: () => Promise<void> | void) => void
  afterEach?: (fn: () => Promise<void> | void) => void
}

/**
 * Policy controlling how localhost mentions in technical prose/code blocks are
 * verified alongside the engine's mandatory localhost deployment-URL checks.
 *
 * For projects whose `validateDist` forbids localhost or loopback hostnames
 * even in prose or feeds, pass:
 * `{ mode: 'forbid', rejectError: /Loopback hostname/i }` (matching your
 * validator's error message).
 */
export interface StaticSiteLocalhostProsePolicy {
  /**
   * - `'allow'` (default): verifies the engine default where technical prose and
   *   code blocks mentioning `http://localhost:3000` build cleanly while localhost
   *   deployment URLs (`<a href>`, `<link rel="canonical">`) fail staging. If a
   *   project `validateDist` hook rejects the prose fixture under `'allow'`, the
   *   error is rethrown with a policy hint pointing to `{ mode: 'forbid', rejectError }`.
   * - `'forbid'`: isolates engine checks via `{ validateDist: () => undefined }`
   *   so engine prose preservation and localhost deployment-URL rejections are
   *   verified cleanly, AND runs the project's real hooks to verify prose
   *   localhost mentions reject matching `rejectError`.
   */
  mode: 'allow' | 'forbid'
  /**
   * Expected error pattern when `mode === 'forbid'` (for example
   * `/Loopback hostname/i`; defaults to `/localhost|Local deployment URL/i`).
   */
  rejectError?: RegExp | string
}

/** Declarative assertion for a project-specific stricter publication policy. */
export interface StaticSitePublicationPolicyCheck<TPost extends StaticSitePost = StaticSitePost> {
  /** Descriptive test name shown in the test runner. */
  name: string
  /** Markdown posts fixture for this policy check. */
  posts?: Readonly<Record<string, string>>
  /** Optional public file overrides merged over `defaultPublicFiles`. */
  publicFiles?: Readonly<Record<string, string | Uint8Array>>
  /** Optional `buildSite` config overrides merged over fixture paths, `siteUrl`, and `basePath`. */
  site?: SiteConfigOverrides
  /** Optional extra hooks passed to `buildSite` for this policy check. */
  hooks?: BuildSiteHooks<TPost>
  /** Whether the project's build should reject or resolve for this fixture. */
  expect: 'reject' | 'resolve'
  /** Required error message pattern when `expect === 'reject'`. */
  expectedError?: RegExp | string
  /** Optional output assertions when `expect === 'resolve'` (use `summary.emitRoot` for mounted subpath builds). */
  assertOutput?: (outDir: string, summary: BuildSummary) => Promise<void> | void
}

/** Project wiring supplied to {@link registerStaticSiteConformanceSuite} and individual conformance checks. */
export interface StaticSiteConformanceTarget<TPost extends StaticSitePost = StaticSitePost> {
  /** Project's `buildSite(overrides?, hooks?)` function. */
  buildSite: (
    overrides?: SiteConfigOverrides,
    hooks?: BuildSiteHooks<TPost>,
  ) => Promise<BuildSummary>
  /** Project's `loadPosts(postsDir, options?)` content loader. */
  loadPosts: (postsDir: string, options?: StaticSiteConformanceLoadOptions) => Promise<TPost[]>
  /** Active route policy or dynamic resolver (defaults to `DEFAULT_SITE_ROUTES` merged with `siteHooks.routes`). */
  routes?: SiteRoutePolicy | (() => SiteRoutePolicy)
  /** Project's `siteHooks` object (consulted for dynamic `routes` when `routes` is omitted). */
  siteHooks?: BuildSiteHooks<TPost>
  /** Project's `defineSiteHooks` helper (defaults to `@molecule/api-static-site`'s `defineSiteHooks`). */
  defineSiteHooks?: (hooks?: BuildSiteHooks<TPost>) => BuildSiteHooks<TPost>
  /** Project's `composeSiteHooks` helper (defaults to `@molecule/api-static-site`'s `composeBuildSiteHooks`). */
  composeSiteHooks?: (
    ...layers: ReadonlyArray<BuildSiteHooks<TPost> | undefined>
  ) => BuildSiteHooks<TPost>
  /** Project's `normalizeBasePath` helper (defaults to `@molecule/api-static-site`'s `normalizeBasePath`). */
  normalizeBasePath?: (raw?: string) => string
  /** Project's `withBase` helper (defaults to `@molecule/api-static-site`'s `withBase`). */
  withBase?: (path: string, basePath: string) => string
  /** Project's `absoluteUrl` helper (defaults to `@molecule/api-static-site`'s `absoluteUrl`). */
  absoluteUrl?: (path: string, siteUrl: string, basePath: string) => string
  /** Optional `describe` suite name (defaults to `'buildSite'`). */
  suiteName?: string
  /** Prefix for temporary fixture directories (defaults to `'static-node-test-'`). */
  fixturePrefix?: string
  /** Default files written into `publicDir` (defaults to `{ 'site.css': 'body { margin: 0; }\n' }`). */
  defaultPublicFiles?: Readonly<Record<string, string | Uint8Array>>
  /** Linked stylesheet relative path checked in output and home HTML (defaults to `'site.css'`). */
  stylesheetPath?: string
  /** Test origin used across conformance fixtures (defaults to `'https://notes.example.com'`). */
  siteUrl?: string
  /** Test subpath base used across conformance fixtures (defaults to `'/blog/'`). */
  basePath?: string
  /** Test nested subpath used for subtree URL ownership checks (defaults to `'/team/docs/'`). */
  nestedBasePath?: string
  /** Factory generating high-entropy synthetic secrets for leak checks (defaults to `randomBytes(12)`). */
  createTestSecret?: () => string
  /**
   * Localhost-in-prose policy. Defaults to `{ mode: 'allow' }` (engine default).
   * Set `{ mode: 'forbid', rejectError: /Loopback hostname/i }` (matching your
   * validator error) when project `validateDist` hooks enforce a stricter prose
   * ban so both the project rule and isolated engine safety checks are verified.
   */
  localhostProsePolicy?: StaticSiteLocalhostProsePolicy
  /** Additional project-specific publication policy assertions executed separately from the 8 core groups. */
  publicationPolicies?: ReadonlyArray<StaticSitePublicationPolicyCheck<TPost>>
}

/** Named executable check descriptor returned by {@link createStaticSiteConformanceChecks}. */
export interface StaticSiteConformanceCheck {
  /** Stable identifier for the conformance group. */
  id:
    | 'outputs-and-drafts'
    | 'mounted-subpath-and-isolation'
    | 'staging-verification-safety'
    | 'subtree-url-ownership'
    | 'frontmatter-dates'
    | 'localhost-url-policy'
    | 'xss-and-feed-escaping'
    | 'metadata-and-offline-hooks'
  /** Human-readable test description. */
  name: string
  /** Executes all assertions for this conformance group. */
  run: () => Promise<void>
}

/** Escape regular expression metacharacters in a literal string. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Normalize a site-relative path to POSIX separators without leading or trailing slashes. */
function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/** Convert a directory-style route path to its emitted relative HTML index path. */
function relIndexPath(routePath: string): string {
  const clean = normalizeRelPath(routePath)
  return clean ? `${clean}/index.html` : 'index.html'
}

/** Write a file relative to `baseDir`, creating parent directories automatically. */
function writeRelativeFile(baseDir: string, relPath: string, content: string | Uint8Array): string {
  const fullPath = join(baseDir, relPath)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content)
  return fullPath
}

/** Resolve active site routes from a target's route callback, static policy, or `siteHooks.routes`. */
function resolveRoutes<TPost extends StaticSitePost>(
  target: StaticSiteConformanceTarget<TPost>,
): SiteRoutePolicy {
  if (typeof target.routes === 'function') return target.routes()
  if (target.routes) return target.routes
  return { ...DEFAULT_SITE_ROUTES, ...target.siteHooks?.routes }
}

/** Test whether `message` satisfies a string substring or `RegExp` pattern. */
function matchesPattern(message: string, pattern: RegExp | string): boolean {
  return typeof pattern === 'string' ? message.includes(pattern) : pattern.test(message)
}

/** Assert that an async action rejects and (when provided) matches `pattern`. */
async function expectRejectsMatching(
  action: () => Promise<unknown>,
  pattern: RegExp | string | undefined,
  label: string,
): Promise<Error> {
  let caught: unknown
  let rejected = false
  try {
    await action()
  } catch (error) {
    rejected = true
    caught = error
  }
  assert.equal(rejected, true, `${label}: expected promise to reject, but it resolved`)
  const err = caught instanceof Error ? caught : new Error(String(caught))
  if (pattern !== undefined) {
    assert.equal(
      matchesPattern(err.message, pattern),
      true,
      `${label}: expected error message "${err.message}" to match ${String(pattern)}`,
    )
  }
  return err
}

/** Create a per-check fixture manager inheriting prefix and default public files from `target`. */
function createCheckFixtures<TPost extends StaticSitePost>(
  target: StaticSiteConformanceTarget<TPost>,
): StaticSiteFixtureManager {
  return createStaticSiteFixtureManager({
    prefix: target.fixturePrefix ?? 'static-node-test-',
    publicFiles: target.defaultPublicFiles ?? DEFAULT_FIXTURE_PUBLIC_FILES,
  })
}

/**
 * Create a single isolated temporary static-site fixture (`root`, `postsDir`,
 * `publicDir`, `outDir`). Call `fixture.cleanup()` when finished or use
 * {@link createStaticSiteFixtureManager} for automatic batch cleanup.
 *
 * @param posts - Map of post filenames to Markdown contents written into `postsDir`.
 * @param options - Optional prefix, `publicFiles`, and root-relative `extraFiles`.
 * @returns Populated {@link StaticSiteFixture}.
 */
export function createStaticSiteFixture(
  posts: Readonly<Record<string, string>> = {},
  options: StaticSiteFixtureOptions = {},
): StaticSiteFixture {
  const root = mkdtempSync(join(tmpdir(), options.prefix ?? 'static-site-test-'))
  const postsDir = join(root, 'posts')
  const publicDir = join(root, 'public')
  const outDir = join(root, 'dist')
  mkdirSync(postsDir, { recursive: true })
  mkdirSync(publicDir, { recursive: true })

  const publicFiles = options.publicFiles ?? DEFAULT_FIXTURE_PUBLIC_FILES
  for (const [name, content] of Object.entries(publicFiles)) {
    writeRelativeFile(publicDir, name, content)
  }
  for (const [name, content] of Object.entries(posts)) {
    writeRelativeFile(postsDir, name, content)
  }
  if (options.extraFiles) {
    for (const [relPath, content] of Object.entries(options.extraFiles)) {
      writeRelativeFile(root, relPath, content)
    }
  }

  return {
    root,
    postsDir,
    publicDir,
    outDir,
    writeFile: (relPath, content) => writeRelativeFile(root, relPath, content),
    writePost: (name, content) => writeRelativeFile(postsDir, name, content),
    writePublic: (name, content) => writeRelativeFile(publicDir, name, content),
    cleanup: () => {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * Create a tracked fixture manager whose temporary directories are removed
 * together by `cleanup()` (for example inside `afterEach`).
 *
 * @param options - Prefix string or default {@link StaticSiteFixtureOptions}.
 * @returns Tracked {@link StaticSiteFixtureManager}.
 */
export function createStaticSiteFixtureManager(
  options: string | StaticSiteFixtureOptions = {},
): StaticSiteFixtureManager {
  const baseOptions: StaticSiteFixtureOptions =
    typeof options === 'string' ? { prefix: options } : options
  const trackedDirs: string[] = []

  return {
    create(posts = {}, overrides = {}) {
      const mergedPublicFiles =
        overrides.publicFiles !== undefined
          ? {
              ...(baseOptions.publicFiles ?? DEFAULT_FIXTURE_PUBLIC_FILES),
              ...overrides.publicFiles,
            }
          : (baseOptions.publicFiles ?? DEFAULT_FIXTURE_PUBLIC_FILES)
      const mergedExtraFiles =
        baseOptions.extraFiles || overrides.extraFiles
          ? { ...baseOptions.extraFiles, ...overrides.extraFiles }
          : undefined
      const fixture = createStaticSiteFixture(posts, {
        prefix: baseOptions.prefix,
        publicFiles: mergedPublicFiles,
        extraFiles: mergedExtraFiles,
      })
      trackedDirs.push(fixture.root)
      return fixture
    },
    cleanup() {
      while (trackedDirs.length > 0) {
        const dir = trackedDirs.pop()
        if (dir) rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

/**
 * Conformance Group 1: verifies HTML pages, feeds (`rss.xml`, `atom.xml`),
 * `sitemap.xml` idempotence on rebuild, `llms.txt`, `posts.json`, strict-CSP
 * inline-script absence, linked stylesheet copy, and draft exclusion.
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteOutputsAndDraftExclusion<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'
  const basePath = target.basePath ?? '/blog/'
  const stylesheetRel = normalizeRelPath(target.stylesheetPath ?? 'site.css')
  const withBase = target.withBase ?? engineWithBase
  const absoluteUrl = target.absoluteUrl ?? engineAbsoluteUrl

  try {
    const routes = resolveRoutes(target)
    const helloRelIndex = relIndexPath(routes.postPath('hello'))
    const draftRelIndex = relIndexPath(routes.postPath('secret-draft'))
    const helloHref = withBase(routes.postPath('hello'), basePath)
    const stylesheetHref = withBase(stylesheetRel, basePath)
    const helloAbsUrl = absoluteUrl(routes.postPath('hello'), siteUrl, basePath)
    const helloMdUrl = absoluteUrl(routes.postMarkdownPath('hello'), siteUrl, basePath)

    const { root, postsDir, publicDir, outDir } = fixtures.create({
      'hello.md':
        '---\ntitle: Hello World\ndate: 2026-05-01\ndescription: First post\ntags: [intro]\n---\n\n## Section\n\nBody text.\n',
      'secret-draft.md':
        '---\ntitle: Secret Draft\ndate: 2026-05-02\ndescription: Unpublished draft post\ntags: [draft]\ndraft: true\n---\n\nUnpublished.\n',
    })
    const opts: SiteConfigOverrides = {
      rootDir: root,
      postsDir,
      publicDir,
      outDir,
      siteUrl,
      basePath,
    }
    const summary = await target.buildSite(opts)
    const emitRoot = summary.emitRoot
    assert.ok(emitRoot, 'buildSite summary must include emitRoot')

    assert.equal(summary.postCount, 1, 'draft post must be excluded from summary.postCount')
    assert.equal(existsSync(join(emitRoot, 'index.html')), true, 'index.html must be emitted')
    assert.equal(
      existsSync(join(emitRoot, stylesheetRel)),
      true,
      `${stylesheetRel} must be copied to output`,
    )
    assert.equal(
      existsSync(join(emitRoot, helloRelIndex)),
      true,
      `${helloRelIndex} must be emitted`,
    )
    assert.equal(
      existsSync(join(emitRoot, draftRelIndex)),
      false,
      `draft ${draftRelIndex} must not be emitted`,
    )
    assert.equal(existsSync(join(emitRoot, '404.html')), true, '404.html must be emitted')

    const homeHtml = readFileSync(join(emitRoot, 'index.html'), 'utf8')
    assert.ok(homeHtml.includes('Hello World'), 'home HTML must include published post title')
    assert.ok(!homeHtml.includes('Secret Draft'), 'home HTML must exclude draft title')
    assert.ok(homeHtml.includes(helloHref), `home HTML must link to ${helloHref}`)
    assert.ok(homeHtml.includes(stylesheetHref), `home HTML must link to ${stylesheetHref}`)
    assert.doesNotMatch(
      homeHtml,
      /<script(?![^>]*\bsrc=)[^>]*>/i,
      'home HTML must not contain inline <script> tags',
    )

    for (const file of ['rss.xml', 'atom.xml', 'sitemap.xml'] as const) {
      const xml = readFileSync(join(emitRoot, file), 'utf8')
      assert.ok(xml.includes(helloAbsUrl), `${file} must contain ${helloAbsUrl}`)
    }
    const llmsTxt = readFileSync(join(emitRoot, 'llms.txt'), 'utf8')
    assert.ok(llmsTxt.includes('Hello World'), 'llms.txt must contain published post title')
    assert.ok(llmsTxt.includes(helloMdUrl), `llms.txt must contain ${helloMdUrl}`)

    const postsJson = JSON.parse(readFileSync(join(emitRoot, 'posts.json'), 'utf8')) as Array<{
      slug: string
    }>
    assert.deepEqual(
      postsJson.map((p) => p.slug),
      ['hello'],
      'posts.json must list only published slugs',
    )

    // Rebuilding in the same process must not accumulate duplicate sitemap entries.
    const rebuilt = await target.buildSite(opts)
    const rebuiltEmitRoot = rebuilt.emitRoot
    assert.ok(rebuiltEmitRoot, 'rebuilt buildSite summary must include emitRoot')
    const rebuiltSitemap = readFileSync(join(rebuiltEmitRoot, 'sitemap.xml'), 'utf8')
    const sitemapMatches = rebuiltSitemap.match(new RegExp(escapeRegExp(helloAbsUrl), 'g')) ?? []
    assert.equal(
      sitemapMatches.length,
      1,
      `rebuilt sitemap.xml must contain ${helloAbsUrl} exactly once`,
    )

    const rebuiltPostsJson = JSON.parse(
      readFileSync(join(rebuiltEmitRoot, 'posts.json'), 'utf8'),
    ) as Array<{ slug: string }>
    assert.deepEqual(
      rebuiltPostsJson.map((p) => p.slug),
      ['hello'],
      'rebuilt posts.json must list only published slugs',
    )
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Conformance Group 2: verifies nested subpath output under `mountBasePath`,
 * traversal rejection in `normalizeBasePath`, and race-free concurrent
 * `loadPosts` calls across distinct `basePath` values.
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteMountedSubpathAndBasePathIsolation<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'
  const basePath = target.basePath ?? '/blog/'
  const stylesheetRel = normalizeRelPath(target.stylesheetPath ?? 'site.css')
  const normalizeBasePath = target.normalizeBasePath ?? engineNormalizeBasePath

  try {
    const routes = resolveRoutes(target)
    const helloRelIndex = relIndexPath(routes.postPath('hello'))
    const { root, postsDir, publicDir, outDir } = fixtures.create({
      'hello.md':
        '---\ntitle: Hello Mounted\ndate: 2026-05-01\ndescription: Mounted post fixture.\ntags: [mounted]\n---\n\nMounted body.\n',
    })
    const mountedSummary = await target.buildSite({
      rootDir: root,
      postsDir,
      publicDir,
      outDir,
      siteUrl,
      basePath,
      mountBasePath: true,
    })

    const mountedRoot = mountedSummary.emitRoot
    assert.ok(mountedRoot, 'mounted buildSite summary must include emitRoot')
    assert.equal(
      mountedRoot,
      resolveMountedDir(mountedSummary.outDir, basePath, true),
      'mounted summary.emitRoot must match resolveMountedDir(summary.outDir, basePath, true)',
    )
    assert.equal(existsSync(join(mountedRoot, 'index.html')), true, 'mounted index.html must exist')
    assert.equal(
      existsSync(join(mountedRoot, stylesheetRel)),
      true,
      `mounted ${stylesheetRel} must exist`,
    )
    assert.equal(
      existsSync(join(mountedRoot, helloRelIndex)),
      true,
      `mounted ${helloRelIndex} must exist`,
    )
    assert.throws(
      () => normalizeBasePath('/../escape/'),
      /Invalid BASE_PATH/,
      'normalizeBasePath must reject traversal segments',
    )

    // Parallel loadPosts calls with distinct basePath values stay isolated (no shared singleton race).
    const concurrent = fixtures.create({
      'links.md':
        '---\ntitle: Links\ndate: 2026-05-01\ndescription: Base path link fixture.\ntags: [links]\n---\n\nSee [About](/about/) and ![Diagram](/images/diagram.svg).\n',
    })
    const [blogPosts, docsPosts, rootPosts] = await Promise.all([
      target.loadPosts(concurrent.postsDir, { basePath: '/blog/' }),
      target.loadPosts(concurrent.postsDir, { basePath: '/docs/' }),
      target.loadPosts(concurrent.postsDir, { basePath: '/' }),
    ])
    const blogHtml = blogPosts[0]?.html ?? ''
    const docsHtml = docsPosts[0]?.html ?? ''
    const rootHtml = rootPosts[0]?.html ?? ''

    assert.ok(
      blogHtml.includes('href="/blog/about/"'),
      'blog loadPosts must prefix links with /blog/',
    )
    assert.ok(
      blogHtml.includes('src="/blog/images/diagram.svg"'),
      'blog loadPosts must prefix images with /blog/',
    )
    assert.ok(!blogHtml.includes('/docs/'), 'blog loadPosts must not leak /docs/')
    assert.ok(
      docsHtml.includes('href="/docs/about/"'),
      'docs loadPosts must prefix links with /docs/',
    )
    assert.ok(
      docsHtml.includes('src="/docs/images/diagram.svg"'),
      'docs loadPosts must prefix images with /docs/',
    )
    assert.ok(!docsHtml.includes('/blog/'), 'docs loadPosts must not leak /blog/')
    assert.ok(rootHtml.includes('href="/about/"'), 'root loadPosts must keep /about/')
    assert.ok(
      rootHtml.includes('src="/images/diagram.svg"'),
      'root loadPosts must keep /images/diagram.svg',
    )
    assert.ok(!rootHtml.includes('/blog/'), 'root loadPosts must not leak /blog/')
    assert.ok(!rootHtml.includes('/docs/'), 'root loadPosts must not leak /docs/')
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Conformance Group 3: verifies staging rejection of broken local images,
 * broken internal links, and leaked secret environment variables (naming the
 * env variable without echoing the secret value).
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteStagingVerificationSafety<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const basePath = target.basePath ?? '/blog/'
  const normalizedBase = (target.normalizeBasePath ?? engineNormalizeBasePath)(basePath)
  const createSecret =
    target.createTestSecret ??
    (() => ['fixture', 'leak', randomBytes(12).toString('hex')].join('-'))

  try {
    const routes = resolveRoutes(target)
    const brokenRelIndex = relIndexPath(routes.postPath('broken-img'))
    const missingImgPath = `${normalizedBase}images/missing.png`
    const missingLinkPath = `${normalizedBase}does-not-exist/`

    const fixture = fixtures.create({
      'broken-img.md': `---\ntitle: Broken Image\ndate: 2026-05-01\ndescription: Broken local image fixture.\ntags: [verify]\n---\n\n![Missing](${missingImgPath})\n`,
    })
    const opts: SiteConfigOverrides = {
      rootDir: fixture.root,
      postsDir: fixture.postsDir,
      publicDir: fixture.publicDir,
      outDir: fixture.outDir,
      basePath,
    }

    await expectRejectsMatching(
      () => target.buildSite(opts),
      new RegExp(
        `Broken local image.*${escapeRegExp(brokenRelIndex)}.*${escapeRegExp(missingImgPath)}`,
      ),
      'broken local image',
    )

    fixture.writePost(
      'broken-img.md',
      `---\ntitle: Broken Link\ndate: 2026-05-01\ndescription: Broken internal link fixture.\ntags: [verify]\n---\n\n[Missing page](${missingLinkPath})\n`,
    )
    await expectRejectsMatching(
      () => target.buildSite(opts),
      new RegExp(
        `Broken local internal link.*${escapeRegExp(brokenRelIndex)}.*${escapeRegExp(missingLinkPath)}`,
      ),
      'broken local internal link',
    )

    const prevKey = process.env.DEEPSEEK_API_KEY
    const fakeSecret = createSecret()
    process.env.DEEPSEEK_API_KEY = fakeSecret
    try {
      fixture.writePost(
        'broken-img.md',
        `---\ntitle: Leak Test\ndate: 2026-05-01\ndescription: Secret leak verification fixture.\ntags: [verify]\n---\n\nOops ${fakeSecret}\n`,
      )
      const err = await expectRejectsMatching(
        () => target.buildSite(opts),
        'DEEPSEEK_API_KEY',
        'secret env var leak',
      )
      assert.ok(
        !err.message.includes(fakeSecret),
        'secret leak error message must redact the secret value',
      )
    } finally {
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevKey
    }
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Conformance Group 4: verifies mounted subtree URL ownership, permitting
 * parent-domain navigation anchors while rejecting broken in-subtree links,
 * bad fragments, root-relative escapes, relative escapes, and out-of-subtree
 * embedded resources (`iframe`, `object`, `embed`, `img`, `script`, `link`,
 * `source`).
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteSubtreeUrlOwnership<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'
  const nestedBasePath = target.nestedBasePath ?? '/team/docs/'
  const absoluteUrl = target.absoluteUrl ?? engineAbsoluteUrl

  try {
    const routes = resolveRoutes(target)
    const helloSubtreeUrl = absoluteUrl(routes.postPath('hello'), siteUrl, nestedBasePath)
    const { root, postsDir, publicDir } = fixtures.create({
      'hello.md': [
        '---',
        'title: Mounted Ownership',
        'date: 2026-05-01',
        'description: Mounted subtree ownership fixture.',
        'tags: [docs]',
        '---',
        '',
        '## Details',
        '',
        `See [main site](${siteUrl}/) and [pricing](${siteUrl}/pricing).`,
        `Also see [in-subtree](${helloSubtreeUrl}#details).`,
        '',
      ].join('\n'),
    })
    const nestedOpts = (name: string): SiteConfigOverrides => ({
      rootDir: root,
      postsDir,
      publicDir,
      outDir: join(root, name),
      siteUrl,
      basePath: nestedBasePath,
    })

    // Parent-domain navigation anchors pass while same-origin anchors inside the mount are verified.
    await target.buildSite(nestedOpts('dist-nested-ok'))

    const rejectedCases: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        'inside-missing',
        `<a href="${absoluteUrl('missing/', siteUrl, nestedBasePath)}">Missing</a>`,
        /target not found/,
      ],
      [
        'inside-bad-frag',
        `<a href="${helloSubtreeUrl}#missing-anchor">Bad Frag</a>`,
        /target anchor not found/,
      ],
      ['root-relative', '<a href="/pricing">Pricing</a>', /outside configured basePath/],
      [
        'relative-escape',
        '<a href="../../../../outside">Outside</a>',
        /outside configured basePath/,
      ],
      ['iframe', `<iframe src="${siteUrl}/embed/"></iframe>`, /outside configured basePath/],
      ['object', `<object data="${siteUrl}/widget.html"></object>`, /outside configured basePath/],
      ['embed', `<embed src="${siteUrl}/doc.pdf" />`, /outside configured basePath/],
      ['img', `<img src="${siteUrl}/logo.png" />`, /outside configured basePath/],
      ['script', `<script src="${siteUrl}/app.js"></script>`, /outside configured basePath/],
      [
        'link',
        `<link rel="stylesheet" href="${siteUrl}/global.css" />`,
        /outside configured basePath/,
      ],
      [
        'source',
        `<picture><source srcset="${siteUrl}/hero.webp 1x" /></picture>`,
        /outside configured basePath/,
      ],
    ]

    for (const [label, snippet, pattern] of rejectedCases) {
      await expectRejectsMatching(
        () =>
          target.buildSite(nestedOpts(`dist-${label}`), {
            renderPost: async ({ defaultRender }) =>
              (await defaultRender()).replace('</body>', `${snippet}</body>`),
          }),
        pattern,
        `mounted subtree rejection (${label})`,
      )
    }
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Conformance Group 5: verifies front-matter date validation (accepting valid
 * leap-day and RFC-2822 dates while rejecting non-date strings and impossible
 * calendar dates with the offending filename).
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteFrontMatterDateValidation<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'

  try {
    const valid = fixtures.create({
      'leap-day.md':
        '---\ntitle: Leap Day\ndate: 2024-02-29\ndescription: Valid leap year date.\ntags: [dates]\n---\n\nValid leap date.\n',
      'rfc-date.md':
        '---\ntitle: RFC Date\ndate: "Fri, 01 May 2026 12:00:00 GMT"\ndescription: Valid RFC-2822 date.\ntags: [dates]\n---\n\nValid RFC-2822 date.\n',
    })
    const summary = await target.buildSite({
      rootDir: valid.root,
      postsDir: valid.postsDir,
      publicDir: valid.publicDir,
      outDir: valid.outDir,
      siteUrl,
    })
    assert.equal(summary.postCount, 2, 'valid leap-day and RFC-2822 dates must build cleanly')

    const relativeDate = fixtures.create({
      'bad-relative.md':
        '---\ntitle: Bad Relative\ndate: next week\ndescription: Invalid relative date fixture.\ntags: [dates]\n---\n\nInvalid date.\n',
    })
    await expectRejectsMatching(
      () =>
        target.buildSite({
          rootDir: relativeDate.root,
          postsDir: relativeDate.postsDir,
          publicDir: relativeDate.publicDir,
          outDir: relativeDate.outDir,
        }),
      /bad-relative\.md.*not a date/i,
      'invalid relative date',
    )

    const nonLeapDate = fixtures.create({
      'non-leap.md':
        '---\ntitle: Non Leap\ndate: 2025-02-29\ndescription: Invalid leap day fixture.\ntags: [dates]\n---\n\nInvalid leap day.\n',
    })
    await expectRejectsMatching(
      () =>
        target.buildSite({
          rootDir: nonLeapDate.root,
          postsDir: nonLeapDate.postsDir,
          publicDir: nonLeapDate.publicDir,
          outDir: nonLeapDate.outDir,
        }),
      /non-leap\.md.*valid calendar date/i,
      'impossible non-leap calendar date',
    )
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Conformance Group 6: verifies the localhost prose vs deployment-URL policy.
 *
 * Under the default `{ mode: 'allow' }` policy, technical prose and code blocks
 * mentioning `http://localhost:3000` build cleanly while localhost deployment
 * URLs (`<a href>`, `<link rel="canonical">`) fail staging with
 * `/Local deployment URL/i`. If a project's custom `validateDist` hook rejects
 * the prose fixture under `{ mode: 'allow' }` while isolated engine
 * verification passes, the original error is rethrown with an actionable policy
 * hint pointing to `localhostProsePolicy: { mode: 'forbid', rejectError }`.
 *
 * Under `{ mode: 'forbid', rejectError: /Loopback hostname/i }`, verifies BOTH:
 * 1. Isolated engine verification (replacing the project's `validateDist` with
 *    `{ validateDist: () => undefined }` via `mergeBuildSiteHooks`) still
 *    preserves prose `http://localhost:3000` and rejects localhost deployment
 *    URLs with `/Local deployment URL/i`.
 * 2. The project's real strict hooks reject prose `http://localhost:3000`
 *    matching `localhostProsePolicy.rejectError`.
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteLocalhostUrlPolicy<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'
  const prosePolicy = target.localhostProsePolicy ?? { mode: 'allow' }

  try {
    const routes = resolveRoutes(target)
    const proseRelIndex = relIndexPath(routes.postPath('local-dev-guide'))
    const localExampleUrl = ['http:', '//localhost:3000'].join('')
    const { root, postsDir, publicDir, outDir } = fixtures.create({
      'local-dev-guide.md': [
        '---',
        'title: Local Dev Guide',
        'date: 2026-05-01',
        'description: Running the preview locally.',
        'tags: [dev]',
        '---',
        '',
        `During local development, start the server and open \`${localExampleUrl}\` in your browser.`,
        '',
        '```bash',
        `curl -i ${localExampleUrl}/health`,
        '```',
        '',
      ].join('\n'),
    })
    const opts: SiteConfigOverrides = {
      rootDir: root,
      postsDir,
      publicDir,
      outDir,
      siteUrl,
      basePath: '/',
    }

    const isolateValidatorHooks: BuildSiteHooks<TPost> = { validateDist: () => undefined }
    const engineIsolationHooks: BuildSiteHooks<TPost> | undefined =
      prosePolicy.mode === 'forbid' ? isolateValidatorHooks : undefined

    let proseSummary: BuildSummary
    try {
      proseSummary = await target.buildSite(opts, engineIsolationHooks)
    } catch (error) {
      const origMessage = error instanceof Error ? error.message : String(error)
      if (prosePolicy.mode === 'allow') {
        let engineAllowsProse = false
        try {
          const probe = await target.buildSite(
            { ...opts, outDir: join(root, 'dist-engine-prose-probe') },
            isolateValidatorHooks,
          )
          const probeEmitRoot = probe.emitRoot
          engineAllowsProse = Boolean(
            probeEmitRoot &&
            existsSync(join(probeEmitRoot, proseRelIndex)) &&
            readFileSync(join(probeEmitRoot, proseRelIndex), 'utf8').includes(localExampleUrl),
          )
        } catch (_probeError) {
          // Intentional: isolated engine probe failed too, so rethrow the original error untouched.
          engineAllowsProse = false
        }
        if (engineAllowsProse) {
          throw new Error(
            `${origMessage}\n\nPolicy hint: engine verification allows technical prose mentioning ${localExampleUrl}, ` +
              "but a project validateDist hook rejected this fixture under localhostProsePolicy: { mode: 'allow' }. " +
              "If your project's validateDist intentionally forbids localhost or loopback mentions in prose, configure " +
              "localhostProsePolicy: { mode: 'forbid', rejectError: /Loopback hostname/i } (matching your validator error) " +
              'so the suite checks both your strict project hook and isolated engine deployment-URL safety.',
            { cause: error },
          )
        }
      } else {
        const expectedProjectReject = prosePolicy.rejectError ?? /localhost|Local deployment URL/i
        if (matchesPattern(origMessage, expectedProjectReject)) {
          throw new Error(
            `${origMessage}\n\nOverride hint: isolated engine verification passed { validateDist: () => undefined } ` +
              "under localhostProsePolicy: { mode: 'forbid' }, but your project validateDist hook still ran. " +
              'Wire buildSite(overrides, hooks) with mergeBuildSiteHooks(siteHooks, hooks) so per-call validateDist overrides replace the project validator.',
            { cause: error },
          )
        }
      }
      throw error
    }

    const proseEmitRoot = proseSummary.emitRoot
    assert.ok(proseEmitRoot, 'buildSite summary must include emitRoot')
    const rendered = readFileSync(join(proseEmitRoot, proseRelIndex), 'utf8')
    assert.ok(
      rendered.includes(localExampleUrl),
      'engine must preserve localhost mentions in technical prose and code blocks',
    )

    await expectRejectsMatching(
      () =>
        target.buildSite(
          { ...opts, outDir: join(root, 'dist-bad-link') },
          {
            ...isolateValidatorHooks,
            renderPost: async ({ defaultRender }) =>
              (await defaultRender()).replace(
                '</body>',
                `<a href="${localExampleUrl}/docs">Broken local link</a></body>`,
              ),
          },
        ),
      /Local deployment URL/i,
      'localhost anchor deployment URL',
    )

    await expectRejectsMatching(
      () =>
        target.buildSite(
          { ...opts, outDir: join(root, 'dist-bad-canonical') },
          {
            ...isolateValidatorHooks,
            renderPost: async ({ defaultRender }) =>
              (await defaultRender()).replace(
                '</head>',
                `<link rel="canonical" href="${localExampleUrl}/local-dev-guide/" /></head>`,
              ),
          },
        ),
      /Local deployment URL/i,
      'localhost canonical deployment URL',
    )

    if (prosePolicy.mode === 'forbid') {
      await expectRejectsMatching(
        () => target.buildSite({ ...opts, outDir: join(root, 'dist-strict-prose') }),
        prosePolicy.rejectError ?? /localhost|Local deployment URL/i,
        'project strict localhost-in-prose policy',
      )
    }
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Conformance Group 7: verifies Markdown XSS payload sanitization (inline
 * `<script>`, `javascript:` links, inline `onerror` handlers) and XML entity
 * escaping in `rss.xml` and `atom.xml`.
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteXssAndFeedEscaping<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'

  try {
    const routes = resolveRoutes(target)
    const hostileRelIndex = relIndexPath(routes.postPath('security-notes'))
    const { root, postsDir, publicDir, outDir } = fixtures.create({
      'security-notes.md': [
        '---',
        'title: "R&D <Security> & \\"Quotes\\" \'2026\'"',
        'date: 2026-05-02',
        'description: "Safe handling of <tags> & \\"entities\\"."',
        'tags: [security]',
        '---',
        '',
        '<script>window.__xss = true</script>',
        '',
        'Check [safe label](javascript:alert(1)) and inline <img src="x" onerror="alert(1)">.',
        '',
      ].join('\n'),
    })

    const summary = await target.buildSite({
      rootDir: root,
      postsDir,
      publicDir,
      outDir,
      siteUrl,
      basePath: '/',
    })
    const emitRoot = summary.emitRoot
    assert.ok(emitRoot, 'buildSite summary must include emitRoot')

    const postHtml = readFileSync(join(emitRoot, hostileRelIndex), 'utf8')
    assert.doesNotMatch(
      postHtml,
      /<script(?![^>]*\bsrc=)[^>]*>/i,
      'rendered post HTML must strip or escape inline <script>',
    )
    assert.doesNotMatch(
      postHtml,
      /href\s*=\s*["']\s*javascript:/i,
      'rendered post HTML must refuse javascript: href URLs',
    )
    assert.doesNotMatch(
      postHtml,
      /<img\b[^>]*\bonerror\s*=/i,
      'rendered post HTML must strip inline onerror event handlers',
    )
    assert.ok(postHtml.includes('safe label'), 'safe link label text must be preserved')

    const rss = readFileSync(join(emitRoot, 'rss.xml'), 'utf8')
    const atom = readFileSync(join(emitRoot, 'atom.xml'), 'utf8')
    assert.ok(rss.includes('R&amp;D &lt;Security&gt;'), 'rss.xml must escape XML title entities')
    assert.ok(!rss.includes('<Security>'), 'rss.xml must not contain raw <Security> tag')
    assert.ok(atom.includes('R&amp;D &lt;Security&gt;'), 'atom.xml must escape XML title entities')
    assert.ok(!atom.includes('<Security>'), 'atom.xml must not contain raw <Security> tag')
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Conformance Group 8: verifies strict/non-strict declared metadata fields,
 * tag validation, empty-body rejection, and offline seeded-cache hook
 * composition without API credentials.
 *
 * @param target - Project static-site wiring.
 */
export async function assertStaticSiteMetadataValidationAndOfflineHookComposition<
  TPost extends StaticSitePost = StaticSitePost,
>(target: StaticSiteConformanceTarget<TPost>): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'
  const defineHooks = target.defineSiteHooks ?? engineDefineSiteHooks<TPost>
  const composeHooks = target.composeSiteHooks ?? composeBuildSiteHooks<TPost>

  try {
    const missingMeta = fixtures.create({
      'missing-author.md':
        '---\ntitle: Missing Author\ndate: 2026-05-03\ndescription: Has description\ntags: [notes]\n---\n\nValid body.\n',
    })
    await expectRejectsMatching(
      () => target.loadPosts(missingMeta.postsDir, { strict: true, requiredFields: ['author'] }),
      /author/i,
      'missing required field (author)',
    )

    const missingDescription = fixtures.create({
      'missing-desc.md':
        '---\ntitle: Missing Description\ndate: 2026-05-03\ntags: [notes]\n---\n\nValid body.\n',
    })
    await expectRejectsMatching(
      () => target.loadPosts(missingDescription.postsDir, { strict: true }),
      /description/i,
      'strict missing description',
    )
    const nonStrictDesc = await target.loadPosts(missingDescription.postsDir, { strict: false })
    assert.equal(nonStrictDesc.length, 1, 'non-strict missing description should load post')
    assert.equal(
      nonStrictDesc[0]?.description,
      'Valid body.',
      'non-strict missing description should fall back to body text',
    )

    const missingTags = fixtures.create({
      'missing-tags.md':
        '---\ntitle: Missing Tags\ndate: 2026-05-03\ndescription: Has description\n---\n\nValid body.\n',
    })
    await expectRejectsMatching(
      () => target.loadPosts(missingTags.postsDir, { strict: true }),
      /tags/i,
      'strict missing tags',
    )
    const nonStrictTags = await target.loadPosts(missingTags.postsDir, { strict: false })
    assert.equal(nonStrictTags.length, 1, 'non-strict missing tags should load post')
    assert.deepEqual(
      nonStrictTags[0]?.tags,
      [],
      'non-strict missing tags should default to empty array',
    )

    const strictDraftMissing = fixtures.create({
      'draft-missing.md':
        '---\ntitle: Incomplete Draft\ndate: 2026-05-03\ndraft: true\n---\n\nDraft body.\n',
    })
    await expectRejectsMatching(
      () => target.loadPosts(strictDraftMissing.postsDir, { strict: true }),
      /description|tags/i,
      'strict incomplete draft',
    )

    const badTags = fixtures.create({
      'bad-tags.md':
        '---\ntitle: Bad Tags\ndate: 2026-05-03\ndescription: Invalid tags type\ntags: not-a-list\n---\n\nValid body.\n',
    })
    await expectRejectsMatching(
      () => target.loadPosts(badTags.postsDir),
      /invalid "tags"/i,
      'non-array tags',
    )

    const blankTag = fixtures.create({
      'blank-tag.md':
        '---\ntitle: Blank Tag\ndate: 2026-05-03\ndescription: Blank tag item\ntags: ["   "]\n---\n\nValid body.\n',
    })
    await expectRejectsMatching(
      () => target.loadPosts(blankTag.postsDir),
      /invalid "tags"/i,
      'blank tag entry',
    )

    const emptyBody = fixtures.create({
      'empty-body.md':
        '---\ntitle: Empty Body\ndate: 2026-05-03\ndescription: No body content\ntags: [notes]\n---\n\n   \n',
    })
    await expectRejectsMatching(
      () => target.loadPosts(emptyBody.postsDir),
      /empty body/i,
      'empty body (default)',
    )
    await expectRejectsMatching(
      () => target.loadPosts(emptyBody.postsDir, { strict: true }),
      /empty body/i,
      'empty body (strict)',
    )

    // Compose isolated seeded-cache enrichment with project hooks cleanly without API credentials.
    const seeded = fixtures.create({
      'cached-post.md':
        '---\ntitle: Cached Post\ndate: 2026-05-04\ndescription: Uses seeded cache offline.\ntags: [cache]\n---\n\nOffline body.\n',
    })
    const cachePath = seeded.writeFile(
      join('.cache', 'seeded-notes.json'),
      JSON.stringify({ 'cached-post': 'Seeded offline note' }),
    )

    const seededNotes = new Map<string, string | null>()
    const cacheHooks = defineHooks({
      enrichPosts: (posts) => {
        const table = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<string, string>
        seededNotes.clear()
        for (const post of posts) {
          seededNotes.set(post.slug, table[post.slug] ?? null)
        }
        return posts
      },
      extraFiles: ({ posts }) => ({
        'seeded-cache-report.json': `${JSON.stringify(
          posts.map((post) => ({ slug: post.slug, note: seededNotes.get(post.slug) ?? null })),
        )}\n`,
      }),
    })
    const composed = composeHooks(cacheHooks, {
      validateDist: (distDir) => {
        if (!existsSync(join(distDir, 'seeded-cache-report.json'))) {
          throw new Error('Missing seeded-cache-report.json')
        }
      },
    })

    const seededSummary = await target.buildSite(
      {
        rootDir: seeded.root,
        postsDir: seeded.postsDir,
        publicDir: seeded.publicDir,
        outDir: seeded.outDir,
        siteUrl,
        basePath: '/',
      },
      composed,
    )
    const seededEmitRoot = seededSummary.emitRoot
    assert.ok(seededEmitRoot, 'buildSite summary must include emitRoot')
    const report = JSON.parse(
      readFileSync(join(seededEmitRoot, 'seeded-cache-report.json'), 'utf8'),
    ) as Array<{ slug: string; note: string | null }>
    assert.deepEqual(report, [{ slug: 'cached-post', note: 'Seeded offline note' }])
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Execute one declarative project-specific publication policy assertion without
 * altering any of the 8 core engine conformance checks.
 *
 * @param target - Project static-site wiring.
 * @param policy - Project-specific publication policy check.
 */
export async function assertStaticSitePublicationPolicy<
  TPost extends StaticSitePost = StaticSitePost,
>(
  target: StaticSiteConformanceTarget<TPost>,
  policy: StaticSitePublicationPolicyCheck<TPost>,
): Promise<void> {
  const fixtures = createCheckFixtures(target)
  const siteUrl = target.siteUrl ?? 'https://notes.example.com'

  try {
    const fixture = fixtures.create(policy.posts ?? {}, {
      ...(policy.publicFiles ? { publicFiles: policy.publicFiles } : {}),
    })
    const opts: SiteConfigOverrides = {
      rootDir: fixture.root,
      postsDir: fixture.postsDir,
      publicDir: fixture.publicDir,
      outDir: fixture.outDir,
      siteUrl,
      basePath: '/',
      ...policy.site,
    }
    if (policy.expect === 'reject') {
      await expectRejectsMatching(
        () => target.buildSite(opts, policy.hooks),
        policy.expectedError,
        `publication policy "${policy.name}"`,
      )
      return
    }
    const summary = await target.buildSite(opts, policy.hooks)
    if (policy.assertOutput) {
      await policy.assertOutput(opts.outDir ?? fixture.outDir, summary)
    }
  } finally {
    fixtures.cleanup()
  }
}

/**
 * Build the ordered list of all 8 static-site engine conformance checks bound
 * to `target`.
 *
 * @param target - Project static-site wiring.
 * @returns Ordered 8-element list of {@link StaticSiteConformanceCheck} descriptors.
 */
export function createStaticSiteConformanceChecks<TPost extends StaticSitePost = StaticSitePost>(
  target: StaticSiteConformanceTarget<TPost>,
): StaticSiteConformanceCheck[] {
  const localhostName =
    target.localhostProsePolicy?.mode === 'forbid'
      ? 'enforces strict localhost prose policy while preserving engine deployment-URL checks'
      : 'allows localhost mentions in technical prose and code blocks while rejecting localhost deployment URLs'

  return [
    {
      id: 'outputs-and-drafts',
      name: 'builds HTML pages, feeds, sitemap, llms.txt, and posts.json while excluding drafts',
      run: () => assertStaticSiteOutputsAndDraftExclusion(target),
    },
    {
      id: 'mounted-subpath-and-isolation',
      name: 'writes nested subpath output when mountBasePath is enabled and rejects traversal paths',
      run: () => assertStaticSiteMountedSubpathAndBasePathIsolation(target),
    },
    {
      id: 'staging-verification-safety',
      name: 'fails staging verification on broken local assets, broken internal links, and leaked secret env vars',
      run: () => assertStaticSiteStagingVerificationSafety(target),
    },
    {
      id: 'subtree-url-ownership',
      name: 'enforces mounted subtree URL ownership for anchors vs embedded resources and relative escapes',
      run: () => assertStaticSiteSubtreeUrlOwnership(target),
    },
    {
      id: 'frontmatter-dates',
      name: 'validates front-matter dates via @molecule/api-content-markdown (rejecting invalid dates with filename and accepting valid leap/RFC-2822 dates)',
      run: () => assertStaticSiteFrontMatterDateValidation(target),
    },
    {
      id: 'localhost-url-policy',
      name: localhostName,
      run: () => assertStaticSiteLocalhostUrlPolicy(target),
    },
    {
      id: 'xss-and-feed-escaping',
      name: 'sanitizes hostile Markdown XSS payloads and escapes XML metadata in feeds',
      run: () => assertStaticSiteXssAndFeedEscaping(target),
    },
    {
      id: 'metadata-and-offline-hooks',
      name: 'validates declared metadata fields, tags, and empty bodies and composes isolated seeded-cache hooks without credentials',
      run: () => assertStaticSiteMetadataValidationAndOfflineHookComposition(target),
    },
  ]
}

/**
 * Register the full 8-group static-site conformance suite (plus any optional
 * project-specific `publicationPolicies`) on a `{ describe, it }` test runner.
 *
 * Projects whose `validateDist` hook forbids localhost/loopback mentions in
 * technical prose or feeds should set
 * `localhostProsePolicy: { mode: 'forbid', rejectError: /Loopback hostname/i }`
 * (matching the project validator's error) so both the strict project hook and
 * isolated engine deployment-URL checks are verified.
 *
 * @param runner - Test runner primitives (`{ describe, it, afterEach? }`, for example from Vitest).
 * @param target - Project static-site wiring (`buildSite`, `loadPosts`, `routes`, `siteHooks`, etc.).
 */
export function registerStaticSiteConformanceSuite<TPost extends StaticSitePost = StaticSitePost>(
  runner: StaticSiteConformanceRunner,
  target: StaticSiteConformanceTarget<TPost>,
): void {
  const checks = createStaticSiteConformanceChecks(target)
  const policies = target.publicationPolicies ?? []

  runner.describe(target.suiteName ?? 'buildSite', () => {
    for (const check of checks) {
      runner.it(check.name, check.run)
    }
    for (const policy of policies) {
      runner.it(policy.name, () => assertStaticSitePublicationPolicy(target, policy))
    }
  })
}
