/**
 * Atomic, staged static-site build orchestration with isolated per-build state.
 *
 * Delegates staging directory creation, symlink-safe public copying, duplicate
 * path collision detection, secret scanning, HTML link/asset verification, and
 * rollback-safe atomic directory swapping to `@molecule/api-static-verify`.
 *
 * @module
 */

import { join } from 'node:path'

import {
  publishStagedBuild,
  verifyStagedOutput,
  type VerifyStagedOutputOptions,
} from '@molecule/api-static-verify'

import {
  assertSafeOutDir,
  DEFAULT_SITE_ROUTES,
  resolveMountedDir,
  resolveSiteConfig,
  resolveSiteEnv,
  toIndexRelPath,
  toSafeRelPath,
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
  SiteRoutePolicy,
  StaticSitePost,
} from './types.js'

export { verifyStagedOutput, type VerifyStagedOutputOptions }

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
 * Build a static site atomically into `site.outDir` with completely isolated
 * per-build state (no shared mutable module maps).
 *
 * Execution order:
 * 1. Resolve `SiteConfig`, merge `baseHooks` + `hooks`, and build `routes`.
 * 2. Load items via `loadPosts` (excluding `draft: true` unless `includeDrafts: true`),
 *    run `hooks.enrichPosts`, and re-filter drafts.
 * 3. Build fresh per-build tag map and pagination slices.
 * 4. Inside `publishStagedBuild()` (`@molecule/api-static-verify`):
 *    copy `publicDir`, render pages, emit raw Markdown copies, emit sitemap /
 *    RSS / Atom / `llms.txt` / `posts.json`, run `options.emit` and
 *    `hooks.extraFiles`.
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

      if (options.copyPublic !== false) {
        await ctx.copyPublicDir(site.publicDir)
      }
      if (options.defaultSiteJs !== undefined && !ctx.written.has(join(ctx.emitRoot, 'site.js'))) {
        await emitText('site.js', options.defaultSiteJs)
      }

      if (render.homePage) {
        for (let i = 0; i < pages.length; i++) {
          const pageNum = i + 1
          const rel = pageNum === 1 ? 'index.html' : `page/${pageNum}/index.html`
          await emitText(rel, await render.homePage(site, pages[i]!, pageNum, pages.length, routes))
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
            return render.postPage(site, post, neighbors, routes)
          }
          const html = effectiveHooks.renderPost
            ? await effectiveHooks.renderPost({ site, post, neighbors, routes, defaultRender })
            : await render.postPage!(site, post, neighbors, routes)
          await emitText(toIndexRelPath(routes.postPath(post.slug)), html)
          emittedHtmlSlugs.add(post.slug)
        }
        if (emitMarkdownCopies && post.rawMarkdown !== undefined) {
          await emitText(toSafeRelPath(routes.postMarkdownPath(post.slug)), post.rawMarkdown)
          emittedMarkdownSlugs.add(post.slug)
        }
      }

      if (render.tagsPage) {
        await emitText('tags/index.html', await render.tagsPage(site, tags, routes))
      }
      if (render.tagPage) {
        for (const [tag, tagPosts] of tags) {
          await emitText(
            toIndexRelPath(routes.tagPath(tag)),
            await render.tagPage(site, tag, tagPosts, routes),
          )
        }
      }
      if (render.aboutPage) {
        await emitText('about/index.html', await render.aboutPage(site))
      }
      if (render.notFoundPage) {
        await emitText('404.html', await render.notFoundPage(site))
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

      if (outputs.postsJson !== false) {
        const postsJsonOpts = typeof outputs.postsJson === 'object' ? outputs.postsJson : {}
        const fileName = toSafeRelPath(postsJsonOpts.fileName ?? 'posts.json')
        await emitText(
          fileName,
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
          staging: ctx,
          emitText,
          emitFile,
        })
      }

      if (effectiveHooks.extraFiles) {
        const extras = await effectiveHooks.extraFiles({ site, posts, tags, routes })
        for (const [relPath, content] of Object.entries(extras)) {
          await emitFile(relPath, content)
        }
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
