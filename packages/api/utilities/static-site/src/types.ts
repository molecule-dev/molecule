/**
 * Public TypeScript interfaces for `@molecule/api-static-site`.
 *
 * @module
 */

import type { AtomAuthor, ChangeFrequency, SitemapUrl } from '@molecule/api-sitemap'
import type { SecretEnvMap, StagedPublishContext } from '@molecule/api-static-verify'

/** Resolved build and preview configuration for a static site. */
export interface SiteConfig {
  title: string
  description: string
  siteUrl: string
  basePath: string
  /**
   * When `true` and `basePath` is a subpath (for example `/docs/`), write and
   * serve built output under `<outDir>/<subpath>/` instead of `<outDir>/`.
   */
  mountBasePath: boolean
  postsPerPage: number
  rootDir: string
  postsDir: string
  publicDir: string
  outDir: string
}

/** Optional overrides passed to {@link resolveSiteConfig}. */
export interface SiteConfigOverrides extends Partial<SiteConfig> {
  /** Fallback title when neither `title` nor `SITE_TITLE` is set. */
  defaultTitle?: string
  /** Fallback description when neither `description` nor `SITE_DESCRIPTION` is set. */
  defaultDescription?: string
  /**
   * Optional isolated environment map (defaults to a shallow copy of `process.env`).
   * Neither `process.env` nor caller-supplied objects are mutated when loading `.env`.
   */
  env?: Record<string, string | undefined>
  /** Whether to load `<rootDir>/.env` before resolving values (defaults to `true`). */
  loadDotEnv?: boolean
}

/**
 * Shared URL and output-path policy consumed by rendering, feeds, sitemap, and
 * build staging.
 *
 * Route methods (`postPath`, `tagPath`) return site-relative HTML directory
 * routes. Build public page links with `withBase(routes.postPath(slug), site.basePath)`
 * (or `absoluteUrl(...)` for canonical/feed URLs); do NOT pass directory routes
 * to `published.href()`, which only resolves emitted files.
 */
export interface SiteRoutePolicy {
  /** Site-relative directory URL path (usually ending with `/`) for an item page, for example `posts/<slug>/` or `docs/<slug>/`. Combine with `withBase(..., site.basePath)`. */
  postPath: (slug: string) => string
  /** Site-relative file path for an item's raw Markdown copy, for example `posts/<slug>.md`. Resolve via `published.href(routes.postMarkdownPath(slug))`. */
  postMarkdownPath: (slug: string) => string
  /** Site-relative directory URL path (usually ending with `/`) for a tag archive page, for example `tags/<tag>/`. Combine with `withBase(..., site.basePath)`. */
  tagPath: (tag: string) => string
}

/** Minimal content item shape supported by the static-site build engine (blogs, docs, changelogs, guides). */
export interface StaticSitePost {
  slug: string
  title: string
  date?: string
  description: string
  tags: readonly string[]
  html?: string
  rawMarkdown?: string
  readingMinutes?: number
  /** Optional per-item author metadata emitted in Atom feeds when provided. */
  author?: AtomAuthor | string
  /** Items with `draft: true` are excluded from HTML, feeds, sitemap, `llms.txt`, and `posts.json` by default. */
  draft?: boolean
}

/**
 * Typed helper for extending {@link StaticSitePost} with explicit project-specific
 * fields while preserving strict excess-property checking.
 */
export type StaticSitePostWith<TExtra extends Record<string, unknown>> = StaticSitePost & TExtra

/**
 * Read-only manifest of site-relative FILE paths actually emitted by the active
 * {@link buildSite} publication pipeline (copied `publicDir` assets, fallback
 * `site.js`, raw Markdown copies, `hooks.extraFiles`, and enabled
 * machine-readable outputs such as `rss.xml`, `atom.xml`, `llms.txt`).
 *
 * Page renderers derive stylesheet, script, feed, and JSON/transcript file
 * links from `published.href(relPath)` so emitted HTML never references omitted
 * files. Directory/page routes (such as `routes.postPath(slug)`,
 * `routes.tagPath(tag)`, `'about/'`, or `'tags/'`) are NOT emitted files in
 * this manifest: build page route links with `withBase(routes.postPath(slug), site.basePath)`.
 */
export interface PublishedSiteAssets {
  /** Normalized site `basePath` applied when building public URLs. */
  readonly basePath: string
  /** Normalized site-relative POSIX file paths (no leading `/`) emitted by the active pipeline. */
  readonly files: ReadonlySet<string>
  /** Returns `true` when emitted file `relPath` exists in the active build's output set. */
  has(relPath: string): boolean
  /**
   * Returns the base-prefixed, segment-encoded public URL ONLY when emitted
   * file `relPath` exists in the active build (for example `'site.css'`,
   * `'margin-notes.css'`, `'posts/<slug>/provenance.json'`, `'posts/<slug>.md'`);
   * returns `undefined` otherwise.
   *
   * Do NOT pass HTML directory/page routes such as `'posts/<slug>/'` or
   * `'tags/'` here: use `withBase(routes.postPath(slug), site.basePath)` instead.
   */
  href(relPath: string): string | undefined
}

/** Context passed to {@link BuildSiteHooks.renderPost}. */
export interface RenderPostHookContext<TPost extends StaticSitePost = StaticSitePost> {
  site: SiteConfig
  post: TPost
  neighbors: { newer?: TPost; older?: TPost }
  routes: SiteRoutePolicy
  published: PublishedSiteAssets
  defaultRender: () => Promise<string> | string
}

/** Context passed to {@link BuildSiteHooks.extraFiles}. */
export interface ExtraFilesHookContext<TPost extends StaticSitePost = StaticSitePost> {
  site: SiteConfig
  posts: readonly TPost[]
  tags: ReadonlyMap<string, TPost[]>
  routes: SiteRoutePolicy
}

/** Context passed to {@link BuildSiteHooks.validateDist}. */
export interface ValidateDistHookContext<TPost extends StaticSitePost = StaticSitePost> {
  site: SiteConfig
  posts: readonly TPost[]
  tags: ReadonlyMap<string, TPost[]>
  stagingDir: string
  emitRoot: string
}

/** Typed hooks to customize routes, items, rendering, extra outputs, watched dirs, and validation. */
export interface BuildSiteHooks<TPost extends StaticSitePost = StaticSitePost> {
  /** Override URL/output path templates (`postPath`, `postMarkdownPath`, `tagPath`). */
  routes?: Partial<SiteRoutePolicy>
  /** Transform, filter, or augment loaded items before rendering HTML, feeds, and indexes. */
  enrichPosts?: (posts: TPost[], site: SiteConfig) => Promise<TPost[]> | TPost[]
  /** Override individual item HTML rendering while keeping feeds, sitemap, and staging intact. */
  renderPost?: (ctx: RenderPostHookContext<TPost>) => Promise<string> | string
  /** Emit additional files into staging (`relPath -> string | Uint8Array`). */
  extraFiles?: (
    ctx: ExtraFilesHookContext<TPost>,
  ) => Promise<Record<string, string | Uint8Array>> | Record<string, string | Uint8Array>
  /** Additional directories for `@molecule/api-static-site/dev` to watch for rebuilds. */
  watchDirs?: (site: SiteConfig) => string[]
  /** Custom validation run on the staged emit directory BEFORE mandatory verification and atomic swap. */
  validateDist?: (stagingDir: string, ctx: ValidateDistHookContext<TPost>) => Promise<void> | void
}

/** Optional page renderers passed to {@link buildSite}. Omit unused pages for non-blog sites. */
export interface StaticSiteRenderer<TPost extends StaticSitePost = StaticSitePost> {
  homePage?: (
    site: SiteConfig,
    posts: readonly TPost[],
    pageNumber: number,
    totalPages: number,
    routes: SiteRoutePolicy,
    published?: PublishedSiteAssets,
  ) => Promise<string> | string
  postPage?: (
    site: SiteConfig,
    post: TPost,
    neighbors: { newer?: TPost; older?: TPost },
    routes: SiteRoutePolicy,
    published?: PublishedSiteAssets,
  ) => Promise<string> | string
  tagsPage?: (
    site: SiteConfig,
    tags: ReadonlyMap<string, TPost[]>,
    routes: SiteRoutePolicy,
    published?: PublishedSiteAssets,
  ) => Promise<string> | string
  tagPage?: (
    site: SiteConfig,
    tag: string,
    posts: readonly TPost[],
    routes: SiteRoutePolicy,
    published?: PublishedSiteAssets,
  ) => Promise<string> | string
  aboutPage?: (site: SiteConfig, published?: PublishedSiteAssets) => Promise<string> | string
  notFoundPage?: (site: SiteConfig, published?: PublishedSiteAssets) => Promise<string> | string
}

/** Context passed to {@link BuildSiteOptions.emit} for arbitrary custom page or asset emission. */
export interface StaticSiteEmitContext<TPost extends StaticSitePost = StaticSitePost> {
  site: SiteConfig
  posts: readonly TPost[]
  tags: ReadonlyMap<string, TPost[]>
  pages: readonly (readonly TPost[])[]
  routes: SiteRoutePolicy
  published: PublishedSiteAssets
  staging: StagedPublishContext
  emitText: (relPath: string, content: string) => Promise<void>
  emitFile: (relPath: string, content: string | Uint8Array) => Promise<void>
}

/** Options for {@link buildSitemapXml}. */
export interface BuildSitemapOptions<TPost extends StaticSitePost = StaticSitePost> {
  site: Pick<SiteConfig, 'siteUrl' | 'basePath'>
  posts: readonly TPost[]
  tags?: ReadonlyMap<string, TPost[]>
  routes?: SiteRoutePolicy
  /** Static site-relative paths to include (for example `['', 'about/', 'tags/']`). */
  staticPaths?: readonly Array<
    string | { path: string; changefreq?: ChangeFrequency; priority?: number; lastmod?: string }
  >[number][]
  /** Additional fully specified sitemap URLs. */
  extraUrls?: readonly SitemapUrl[]
  /** Whether to include tag archive URLs (defaults to `Boolean(tags && tags.size > 0)`). */
  includeTags?: boolean
  /** Pretty-print XML output (defaults to `false`). */
  pretty?: boolean
}

/** Options for {@link buildRssXml}. */
export interface BuildRssOptions<TPost extends StaticSitePost = StaticSitePost> {
  site: Pick<SiteConfig, 'title' | 'description' | 'siteUrl' | 'basePath'>
  posts: readonly TPost[]
  routes?: SiteRoutePolicy
  language?: string
  lastBuildDate?: string | Date
  pretty?: boolean
}

/** Options for {@link buildAtomXml}. */
export interface BuildAtomOptions<TPost extends StaticSitePost = StaticSitePost> {
  site: Pick<SiteConfig, 'title' | 'description' | 'siteUrl' | 'basePath'>
  posts: readonly TPost[]
  routes?: SiteRoutePolicy
  /** Feed-level author metadata (defaults to `{ name: site.title }` for RFC 4287 compliance). */
  author?: AtomAuthor | string
  updated?: string | Date
  pretty?: boolean
}

/** Options for {@link buildLlmsTxt}. */
export interface BuildLlmsTxtOptions<TPost extends StaticSitePost = StaticSitePost> {
  site: Pick<SiteConfig, 'title' | 'description' | 'siteUrl' | 'basePath'>
  posts: readonly TPost[]
  routes?: SiteRoutePolicy
  /** Markdown section heading above the item list (defaults to `'Posts'`). */
  sectionHeading?: string
  /** Link to each item's raw Markdown copy when emitted (defaults to `true`). */
  preferMarkdownLinks?: boolean
  /**
   * Optional predicate indicating whether a raw Markdown copy was actually
   * emitted for `post`. When omitted, falls back to `post.rawMarkdown !== undefined`.
   */
  hasMarkdownCopy?: (post: TPost) => boolean
  /**
   * Optional predicate indicating whether an HTML page was actually emitted
   * for `post`. When omitted, defaults to `() => true`. Posts with neither an
   * emitted Markdown copy (when `preferMarkdownLinks` is enabled) nor an
   * emitted HTML page are omitted from `llms.txt`.
   */
  hasHtmlPage?: (post: TPost) => boolean
}

/** Options for {@link buildPostsJson}. */
export interface BuildPostsJsonOptions<TPost extends StaticSitePost = StaticSitePost> {
  site: Pick<SiteConfig, 'siteUrl' | 'basePath'>
  posts: readonly TPost[]
  routes?: SiteRoutePolicy
  /** Optional custom serializer per item. */
  mapItem?: (post: TPost, url: string) => Record<string, unknown>
}

/** Toggle and customize standard machine-readable outputs emitted by {@link buildSite}. */
export interface StaticSiteOutputsOptions<TPost extends StaticSitePost = StaticSitePost> {
  /** Emit `sitemap.xml` (default `true`). Pass `false` to skip or customize options. */
  sitemap?: boolean | Omit<BuildSitemapOptions<TPost>, 'site' | 'posts' | 'tags' | 'routes'>
  /** Emit `rss.xml` (default `true`). Pass `false` to skip or customize options. */
  rss?: boolean | Omit<BuildRssOptions<TPost>, 'site' | 'posts' | 'routes'>
  /** Emit `atom.xml` (default `true`). Pass `false` to skip or customize options. */
  atom?: boolean | Omit<BuildAtomOptions<TPost>, 'site' | 'posts' | 'routes'>
  /** Emit raw Markdown copies at `routes.postMarkdownPath(slug)` (default `true`). */
  markdownCopies?: boolean
  /** Emit `llms.txt` (default `true`). Pass `false` to skip or customize options. */
  llmsTxt?: boolean | Omit<BuildLlmsTxtOptions<TPost>, 'site' | 'posts' | 'routes'>
  /** Emit `posts.json` (default `true`, or specify custom output path via `fileName`). */
  postsJson?:
    | boolean
    | (Omit<BuildPostsJsonOptions<TPost>, 'site' | 'posts' | 'routes'> & {
        fileName?: string
      })
}

/** Options for {@link buildSite}. */
export interface BuildSiteOptions<TPost extends StaticSitePost = StaticSitePost> {
  /** Site config overrides (merged with `.env` and environment variables). */
  site?: SiteConfigOverrides
  /** Base project-level hooks (for example `siteHooks`). */
  baseHooks?: BuildSiteHooks<TPost>
  /** Per-call hook overrides merged on top of `baseHooks`. */
  hooks?: BuildSiteHooks<TPost>
  /** Loads content items for this build. Items with `draft: true` are excluded by default. */
  loadPosts?: (site: SiteConfig) => Promise<TPost[]> | TPost[]
  /** Include items with `draft: true` (defaults to `false`). */
  includeDrafts?: boolean
  /** Page renderers for standard site pages (all optional). */
  render?: StaticSiteRenderer<TPost>
  /** Custom emitter running inside the staged build context. */
  emit?: (ctx: StaticSiteEmitContext<TPost>) => Promise<void> | void
  /** Copy `site.publicDir` safely into staging when it exists (defaults to `true`). */
  copyPublic?: boolean
  /** Fallback `site.js` emitted only when `public/site.js` was not already copied. */
  defaultSiteJs?: string
  /** Emit raw Markdown copies at `routes.postMarkdownPath(slug)` when `post.rawMarkdown` is defined (defaults to `true`). */
  emitMarkdownCopies?: boolean
  /** Configure `sitemap.xml`, `rss.xml`, `atom.xml`, `llms.txt`, and `posts.json` emission. */
  outputs?: StaticSiteOutputsOptions<TPost>
  /** Optional environment map forwarded to `@molecule/api-static-verify` secret scanning. */
  env?: SecretEnvMap
  /** Optional filesystem rename override forwarded to `publishStagedBuild` (useful in tests). */
  swapRenamer?: (from: string, to: string) => Promise<void>
}

/** Summary returned by {@link buildSite}. */
export interface BuildSummary {
  /** Canonical published output directory (`site.outDir`). */
  outDir: string
  /** Canonical emit directory inside `outDir` (mounted subpath when `mountBasePath` is `true`). */
  emitRoot: string
  /** Number of published items included in the build. */
  postCount: number
  /** Number of distinct tags across published items. */
  tagCount: number
  /** Total regular files verified and published. */
  fileCount: number
}
