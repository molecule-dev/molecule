/**
 * Atomic, staged static-site build orchestration with isolated per-build state.
 *
 * Delegates staging directory creation, symlink-safe public copying, duplicate
 * path collision detection, secret scanning, HTML link/asset verification, and
 * rollback-safe atomic directory swapping to `@molecule/api-static-verify`.
 *
 * @module
 */

import { join, sep } from 'node:path'

import {
  publishStagedBuild,
  verifyStagedOutput,
  type VerifyStagedOutputOptions,
} from '@molecule/api-static-verify'

import {
  assertSafeOutDir,
  DEFAULT_SITE_ROUTES,
  normalizeBasePath,
  resolveMountedDir,
  resolveSiteConfig,
  resolveSiteEnv,
  toIndexRelPath,
  toSafeRelPath,
  withBase,
} from './config.js'
import {
  buildAtomXml,
  buildLlmsTxt,
  buildPostsJson,
  buildRssXml,
  buildSitemapXml,
  collectTags,
  paginate,
} from './outputs.js'
import type {
  BuildSiteHooks,
  BuildSiteOptions,
  BuildSummary,
  PublishedSiteAssets,
  SiteConfig,
  SiteRoutePolicy,
  StaticSitePost,
} from './types.js'

export { verifyStagedOutput, type VerifyStagedOutputOptions }

/** Normalizes a site-relative file path to POSIX separators without leading dot/slashes or trailing slashes. */
function normalizeRelFilePath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+$/, '')
}

/**
 * Resolves `relPath` against the canonical set of emitted relative disk paths,
 * accepting both decoded disk paths and percent-encoded URL-style relative paths.
 */
function resolveEmittedFileKey(files: ReadonlySet<string>, relPath: string): string | undefined {
  const normalized = normalizeRelFilePath(relPath)
  if (!normalized) return undefined
  if (files.has(normalized)) return normalized
  if (normalized.includes('%')) {
    try {
      const decoded = toSafeRelPath(normalized)
      if (decoded && files.has(decoded)) return decoded
    } catch (_error) {
      // Malformed percent-encoding simply means no emitted file matches.
      return undefined
    }
  }
  return undefined
}

/**
 * Creates a read-only {@link PublishedSiteAssets} manifest from a site's
 * `basePath` and the site-relative FILE paths emitted into staging.
 *
 * `published.href(relPath)` resolves emitted asset, feed, JSON, and Markdown
 * file paths only (returning `undefined` for missing files or HTML directory
 * routes). Build page/directory links with `withBase(routes.postPath(slug), site.basePath)`.
 *
 * @param site - Site config subset containing `basePath`.
 * @param emittedPaths - Iterable of site-relative emitted file paths (for example `'margin-notes.css'`).
 * @returns Read-only {@link PublishedSiteAssets} manifest.
 */
export function createPublishedSiteAssets(
  site: Pick<SiteConfig, 'basePath'>,
  emittedPaths: Iterable<string>,
): PublishedSiteAssets {
  const basePath = normalizeBasePath(site.basePath)
  const internalFiles = new Set<string>()
  for (const raw of emittedPaths) {
    const normalized = normalizeRelFilePath(raw)
    if (normalized) internalFiles.add(normalized)
  }
  const exposedFiles: ReadonlySet<string> = new Set(internalFiles)
  return Object.freeze({
    basePath,
    files: exposedFiles,
    has(relPath: string): boolean {
      return resolveEmittedFileKey(internalFiles, relPath) !== undefined
    },
    href(relPath: string): string | undefined {
      const matched = resolveEmittedFileKey(internalFiles, relPath)
      if (matched === undefined) return undefined
      const encoded = matched
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/')
      return withBase(encoded, basePath)
    },
  })
}

/**
 * Identity helper for authoring typed project-level {@link BuildSiteHooks}.
 *
 * @param hooks - Site hook definitions.
 * @returns The same typed hooks object.
 */
export function defineSiteHooks<TPost extends StaticSitePost = StaticSitePost>(
  hooks: BuildSiteHooks<TPost> = {},
): BuildSiteHooks<TPost> {
  return hooks
}

/**
 * Merge base project hooks with per-call hook overrides without dropping
 * unrelated default hooks or nested `routes` entries.
 *
 * @param base - Base hooks (for example project-level `siteHooks`).
 * @param overrides - Partial per-call overrides.
 * @returns Fresh merged {@link BuildSiteHooks}.
 */
export function mergeBuildSiteHooks<TPost extends StaticSitePost = StaticSitePost>(
  base: BuildSiteHooks<TPost> = {},
  overrides: BuildSiteHooks<TPost> = {},
): BuildSiteHooks<TPost> {
  const mergedRoutes: Partial<SiteRoutePolicy> = { ...base.routes }
  if (overrides.routes) {
    for (const [key, value] of Object.entries(overrides.routes) as Array<
      [keyof SiteRoutePolicy, SiteRoutePolicy[keyof SiteRoutePolicy] | undefined]
    >) {
      if (value !== undefined) mergedRoutes[key] = value
    }
  }
  const merged: BuildSiteHooks<TPost> = { ...base }
  if (overrides.enrichPosts !== undefined) merged.enrichPosts = overrides.enrichPosts
  if (overrides.renderPost !== undefined) merged.renderPost = overrides.renderPost
  if (overrides.extraFiles !== undefined) merged.extraFiles = overrides.extraFiles
  if (overrides.watchDirs !== undefined) merged.watchDirs = overrides.watchDirs
  if (overrides.validateDist !== undefined) merged.validateDist = overrides.validateDist
  if (Object.keys(mergedRoutes).length > 0) merged.routes = mergedRoutes
  return merged
}

/**
 * Compose multiple {@link BuildSiteHooks} layers left-to-right so every layer
 * contributes instead of replacing earlier hooks:
 *
 * - `routes`: merged left-to-right (later keys override earlier keys).
 * - `enrichPosts`: chained sequentially (each layer receives the prior layer's posts).
 * - `renderPost`: chained as middleware (outer layer's `defaultRender()` invokes the prior layer's `renderPost`, down to `render.postPage`).
 * - `extraFiles`: executed left-to-right and merged into one output map (later layers win on identical normalized paths).
 * - `watchDirs`: concatenated and deduplicated in order.
 * - `validateDist`: executed sequentially left-to-right (every validator runs).
 *
 * Use {@link mergeBuildSiteHooks} when a caller explicitly wants per-call
 * hooks to replace matching base hooks.
 *
 * @param layers - Ordered hook layers to compose.
 * @returns Fresh composed {@link BuildSiteHooks}.
 */
export function composeBuildSiteHooks<TPost extends StaticSitePost = StaticSitePost>(
  ...layers: ReadonlyArray<BuildSiteHooks<TPost> | undefined>
): BuildSiteHooks<TPost> {
  const active = layers.filter((layer): layer is BuildSiteHooks<TPost> => layer !== undefined)
  if (active.length === 0) return {}

  const mergedRoutes: Partial<SiteRoutePolicy> = {}
  const enrichers: Array<NonNullable<BuildSiteHooks<TPost>['enrichPosts']>> = []
  const postRenderers: Array<NonNullable<BuildSiteHooks<TPost>['renderPost']>> = []
  const extraFileEmitters: Array<NonNullable<BuildSiteHooks<TPost>['extraFiles']>> = []
  const watchDirResolvers: Array<NonNullable<BuildSiteHooks<TPost>['watchDirs']>> = []
  const validators: Array<NonNullable<BuildSiteHooks<TPost>['validateDist']>> = []

  for (const layer of active) {
    if (layer.routes) {
      for (const [key, value] of Object.entries(layer.routes) as Array<
        [keyof SiteRoutePolicy, SiteRoutePolicy[keyof SiteRoutePolicy] | undefined]
      >) {
        if (value !== undefined) mergedRoutes[key] = value
      }
    }
    if (layer.enrichPosts) enrichers.push(layer.enrichPosts)
    if (layer.renderPost) postRenderers.push(layer.renderPost)
    if (layer.extraFiles) extraFileEmitters.push(layer.extraFiles)
    if (layer.watchDirs) watchDirResolvers.push(layer.watchDirs)
    if (layer.validateDist) validators.push(layer.validateDist)
  }

  const composed: BuildSiteHooks<TPost> = {}
  if (Object.keys(mergedRoutes).length > 0) composed.routes = mergedRoutes
  if (enrichers.length === 1) {
    composed.enrichPosts = enrichers[0]
  } else if (enrichers.length > 1) {
    composed.enrichPosts = async (posts, site) => {
      let current = posts
      for (const fn of enrichers) {
        current = await fn(current, site)
      }
      return current
    }
  }
  if (postRenderers.length === 1) {
    composed.renderPost = postRenderers[0]
  } else if (postRenderers.length > 1) {
    composed.renderPost = async (ctx) => {
      const invoke = (index: number): Promise<string> | string => {
        if (index < 0) return ctx.defaultRender()
        return postRenderers[index]!({
          ...ctx,
          defaultRender: () => invoke(index - 1),
        })
      }
      return invoke(postRenderers.length - 1)
    }
  }
  if (extraFileEmitters.length === 1) {
    composed.extraFiles = extraFileEmitters[0]
  } else if (extraFileEmitters.length > 1) {
    composed.extraFiles = async (ctx) => {
      const merged: Record<string, string | Uint8Array> = {}
      const keyByNormalized = new Map<string, string>()
      for (const fn of extraFileEmitters) {
        const produced = await fn(ctx)
        for (const [relPath, content] of Object.entries(produced)) {
          const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
          const existingKey = keyByNormalized.get(norm)
          if (existingKey !== undefined && existingKey !== relPath) {
            delete merged[existingKey]
          }
          keyByNormalized.set(norm, relPath)
          merged[relPath] = content
        }
      }
      return merged
    }
  }
  if (watchDirResolvers.length === 1) {
    composed.watchDirs = watchDirResolvers[0]
  } else if (watchDirResolvers.length > 1) {
    composed.watchDirs = (site) => {
      const seen = new Set<string>()
      const dirs: string[] = []
      for (const fn of watchDirResolvers) {
        for (const dir of fn(site)) {
          if (!seen.has(dir)) {
            seen.add(dir)
            dirs.push(dir)
          }
        }
      }
      return dirs
    }
  }
  if (validators.length === 1) {
    composed.validateDist = validators[0]
  } else if (validators.length > 1) {
    composed.validateDist = async (stagingDir, ctx) => {
      for (const fn of validators) {
        await fn(stagingDir, ctx)
      }
    }
  }
  return composed
}

/**
 * Build a static site atomically into `site.outDir` with completely isolated
 * per-build state (no shared mutable module maps).
 *
 * Execution order:
 * 1. Resolve `SiteConfig`, merge `baseHooks` + `hooks`, and build `routes`.
 * 2. Load items via `loadPosts` (excluding `draft: true` unless `includeDrafts: true`),
 *    run `hooks.enrichPosts`, and re-filter drafts.
 * 3. Build fresh per-build tag map and pagination slices.
 * 4. Inside `publishStagedBuild()` (`@molecule/api-static-verify`):
 *    copy `publicDir`, emit fallback `site.js`, raw Markdown copies, and
 *    `hooks.extraFiles`, build a read-only `PublishedSiteAssets` manifest of
 *    actually emitted artifacts, render pages with that manifest, emit
 *    sitemap / RSS / Atom / `llms.txt` / `posts.json`, and run `options.emit`.
 * 5. Run `hooks.validateDist`, then mandatory `verifyStagedOutput()`, then
 *    rollback-safe atomic swap into `outDir`.
 *
 * @param options - Build configuration, loaders, renderers, hooks, and output options.
 * @returns Summary containing resolved `outDir`, `emitRoot`, `postCount`, `tagCount`, and `fileCount`.
 */
export async function buildSite<TPost extends StaticSitePost = StaticSitePost>(
  options: BuildSiteOptions<TPost> = {},
): Promise<BuildSummary> {
  const buildEnv = resolveSiteEnv(options.site, options.env)
  const site = Object.freeze(
    resolveSiteConfig({ ...options.site, env: buildEnv, loadDotEnv: false }),
  )
  assertSafeOutDir(site)
  const safeOutDir = site.outDir
  const effectiveHooks = mergeBuildSiteHooks(options.baseHooks, options.hooks)
  const routes: SiteRoutePolicy = Object.freeze({
    ...DEFAULT_SITE_ROUTES,
    ...effectiveHooks.routes,
  })
  const includeDrafts = Boolean(options.includeDrafts)

  const rawLoaded = options.loadPosts ? await options.loadPosts(site) : []
  const preFiltered = includeDrafts
    ? [...rawLoaded]
    : rawLoaded.filter((post) => post.draft !== true)
  const enriched = effectiveHooks.enrichPosts
    ? await effectiveHooks.enrichPosts(preFiltered, site)
    : preFiltered
  const posts = includeDrafts ? [...enriched] : enriched.filter((post) => post.draft !== true)

  const tags = collectTags(posts)
  const pages = paginate(posts, site.postsPerPage)
  const render = options.render ?? {}
  const outputs = options.outputs ?? {}
  const emitMarkdownCopies =
    options.emitMarkdownCopies !== false && outputs.markdownCopies !== false

  // Re-verify outDir safety immediately before staging and publishing so no
  // hook or filesystem side effect can redirect publication into a protected path.
  assertSafeOutDir({ ...site, outDir: safeOutDir })

  const published = await publishStagedBuild({
    outDir: safeOutDir,
    basePath: site.basePath,
    siteUrl: site.siteUrl,
    mountBasePath: site.mountBasePath,
    env: buildEnv,
    swapRenamer: options.swapRenamer,
    build: async (ctx) => {
      const emitText = (relPath: string, content: string): Promise<void> =>
        ctx.writeTextFile(relPath, content)
      const emitFile = (relPath: string, content: string | Uint8Array): Promise<void> =>
        ctx.writeFile(relPath, content)
      const emittedHtmlSlugs = new Set<string>()
      const emittedMarkdownSlugs = new Set<string>()
      const emitRootPrefix = ctx.emitRoot.endsWith(sep) ? ctx.emitRoot : `${ctx.emitRoot}${sep}`
      const collectWrittenRelPaths = (): Set<string> => {
        const rels = new Set<string>()
        for (const fullPath of ctx.written) {
          if (fullPath.startsWith(emitRootPrefix)) {
            const rel = fullPath.slice(emitRootPrefix.length).split(sep).join('/')
            if (rel) rels.add(rel)
          }
        }
        return rels
      }

      if (options.copyPublic !== false) {
        await ctx.copyPublicDir(site.publicDir)
      }
      if (options.defaultSiteJs !== undefined && !ctx.written.has(join(ctx.emitRoot, 'site.js'))) {
        await emitText('site.js', options.defaultSiteJs)
      }

      for (const post of posts) {
        if (emitMarkdownCopies && post.rawMarkdown !== undefined) {
          await emitText(toSafeRelPath(routes.postMarkdownPath(post.slug)), post.rawMarkdown)
          emittedMarkdownSlugs.add(post.slug)
        }
      }

      if (effectiveHooks.extraFiles) {
        const extras = await effectiveHooks.extraFiles({ site, posts, tags, routes })
        for (const [relPath, content] of Object.entries(extras)) {
          await emitFile(relPath, content)
        }
      }

      const postsJsonOpts = typeof outputs.postsJson === 'object' ? outputs.postsJson : {}
      const postsJsonFileName =
        outputs.postsJson !== false ? toSafeRelPath(postsJsonOpts.fileName ?? 'posts.json') : null

      const preRenderManifest = collectWrittenRelPaths()
      if (outputs.sitemap !== false) preRenderManifest.add('sitemap.xml')
      if (outputs.rss !== false) preRenderManifest.add('rss.xml')
      if (outputs.atom !== false) preRenderManifest.add('atom.xml')
      if (outputs.llmsTxt !== false) preRenderManifest.add('llms.txt')
      if (postsJsonFileName) preRenderManifest.add(postsJsonFileName)
      const publishedAssets = createPublishedSiteAssets(site, preRenderManifest)

      if (render.homePage) {
        for (let i = 0; i < pages.length; i++) {
          const pageNum = i + 1
          const rel = pageNum === 1 ? 'index.html' : `page/${pageNum}/index.html`
          await emitText(
            rel,
            await render.homePage(site, pages[i]!, pageNum, pages.length, routes, publishedAssets),
          )
        }
      }

      for (let i = 0; i < posts.length; i++) {
        const post = posts[i]!
        const neighbors = {
          newer: i > 0 ? posts[i - 1] : undefined,
          older: i + 1 < posts.length ? posts[i + 1] : undefined,
        }
        if (render.postPage || effectiveHooks.renderPost) {
          const defaultRender = (): Promise<string> | string => {
            if (!render.postPage) {
              throw new Error(
                `renderPost hook called defaultRender() for "${post.slug}", but no render.postPage was supplied`,
              )
            }
            return render.postPage(site, post, neighbors, routes, publishedAssets)
          }
          const html = effectiveHooks.renderPost
            ? await effectiveHooks.renderPost({
                site,
                post,
                neighbors,
                routes,
                published: publishedAssets,
                defaultRender,
              })
            : await render.postPage!(site, post, neighbors, routes, publishedAssets)
          await emitText(toIndexRelPath(routes.postPath(post.slug)), html)
          emittedHtmlSlugs.add(post.slug)
        }
      }

      if (render.tagsPage) {
        await emitText(
          'tags/index.html',
          await render.tagsPage(site, tags, routes, publishedAssets),
        )
      }
      if (render.tagPage) {
        for (const [tag, tagPosts] of tags) {
          await emitText(
            toIndexRelPath(routes.tagPath(tag)),
            await render.tagPage(site, tag, tagPosts, routes, publishedAssets),
          )
        }
      }
      if (render.aboutPage) {
        await emitText('about/index.html', await render.aboutPage(site, publishedAssets))
      }
      if (render.notFoundPage) {
        await emitText('404.html', await render.notFoundPage(site, publishedAssets))
      }

      const emittedHtmlPosts = posts.filter((post) => emittedHtmlSlugs.has(post.slug))

      if (outputs.sitemap !== false) {
        const sitemapOpts = typeof outputs.sitemap === 'object' ? outputs.sitemap : {}
        const defaultStaticPaths: Array<{
          path: string
          changefreq?: 'daily' | 'weekly' | 'monthly'
          priority?: number
        }> = []
        if (render.homePage) {
          defaultStaticPaths.push({ path: '', changefreq: 'daily', priority: 1.0 })
        }
        if (render.aboutPage) {
          defaultStaticPaths.push({ path: 'about/', changefreq: 'monthly' })
        }
        if (render.tagsPage) {
          defaultStaticPaths.push({ path: 'tags/', changefreq: 'weekly' })
        }
        const sitemapXml = await buildSitemapXml({
          site,
          posts: emittedHtmlPosts,
          tags,
          routes,
          staticPaths: sitemapOpts.staticPaths ?? defaultStaticPaths,
          includeTags: sitemapOpts.includeTags ?? Boolean(render.tagPage && tags.size > 0),
          extraUrls: sitemapOpts.extraUrls,
          pretty: sitemapOpts.pretty,
        })
        await emitText('sitemap.xml', sitemapXml)
      }

      if (outputs.rss !== false) {
        const rssOpts = typeof outputs.rss === 'object' ? outputs.rss : {}
        await emitText(
          'rss.xml',
          await buildRssXml({
            site,
            posts: emittedHtmlPosts,
            routes,
            language: rssOpts.language,
            lastBuildDate: rssOpts.lastBuildDate,
            pretty: rssOpts.pretty,
          }),
        )
      }

      if (outputs.atom !== false) {
        const atomOpts = typeof outputs.atom === 'object' ? outputs.atom : {}
        await emitText(
          'atom.xml',
          await buildAtomXml({
            site,
            posts: emittedHtmlPosts,
            routes,
            author: atomOpts.author,
            updated: atomOpts.updated,
            pretty: atomOpts.pretty,
          }),
        )
      }

      if (outputs.llmsTxt !== false) {
        const llmsOpts = typeof outputs.llmsTxt === 'object' ? outputs.llmsTxt : {}
        await emitText(
          'llms.txt',
          buildLlmsTxt({
            site,
            posts,
            routes,
            sectionHeading: llmsOpts.sectionHeading,
            preferMarkdownLinks: emitMarkdownCopies && llmsOpts.preferMarkdownLinks !== false,
            hasMarkdownCopy: (post) =>
              emittedMarkdownSlugs.has(post.slug) &&
              (llmsOpts.hasMarkdownCopy ? llmsOpts.hasMarkdownCopy(post) : true),
            hasHtmlPage: (post) =>
              emittedHtmlSlugs.has(post.slug) &&
              (llmsOpts.hasHtmlPage ? llmsOpts.hasHtmlPage(post) : true),
          }),
        )
      }

      if (outputs.postsJson !== false && postsJsonFileName) {
        await emitText(
          postsJsonFileName,
          buildPostsJson({
            site,
            posts: postsJsonOpts.mapItem ? posts : emittedHtmlPosts,
            routes,
            mapItem: postsJsonOpts.mapItem,
          }),
        )
      }

      if (options.emit) {
        await options.emit({
          site,
          posts,
          tags,
          pages,
          routes,
          published: createPublishedSiteAssets(site, collectWrittenRelPaths()),
          staging: ctx,
          emitText,
          emitFile,
        })
      }
    },
    validateDist: async (emitRoot, { stagingDir }) => {
      if (effectiveHooks.validateDist) {
        await effectiveHooks.validateDist(emitRoot, { site, posts, tags, stagingDir, emitRoot })
      }
      assertSafeOutDir({ ...site, outDir: safeOutDir })
    },
  })

  return {
    outDir: published.outDir,
    emitRoot: resolveMountedDir(published.outDir, site.basePath, site.mountBasePath),
    postCount: posts.length,
    tagCount: tags.size,
    fileCount: published.fileCount,
  }
}
