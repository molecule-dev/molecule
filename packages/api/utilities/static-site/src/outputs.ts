/**
 * Isolated per-build feed, sitemap, `llms.txt`, `posts.json`, tag grouping,
 * and pagination helpers for `@molecule/api-static-site`.
 *
 * Every XML helper instantiates a fresh `@molecule/api-sitemap-xml` provider
 * per call so concurrent builds and repeated watch rebuilds share zero mutable
 * state.
 *
 * @module
 */

import { createProvider as createXmlSitemapProvider } from '@molecule/api-sitemap-xml'

import { absoluteUrl, DEFAULT_SITE_ROUTES } from './config.js'
import type {
  BuildAtomOptions,
  BuildLlmsTxtOptions,
  BuildPostsJsonOptions,
  BuildRssOptions,
  BuildSitemapOptions,
  StaticSitePost,
} from './types.js'

/**
 * Group published items by tag name into a fresh, alphabetically sorted `Map`.
 *
 * @param posts - Published items.
 * @returns Fresh `Map<string, TPost[]>` sorted alphabetically by tag.
 */
export function collectTags<TPost extends StaticSitePost>(
  posts: readonly TPost[],
): Map<string, TPost[]> {
  const map = new Map<string, TPost[]>()
  for (const post of posts) {
    for (const tag of post.tags) {
      const list = map.get(tag)
      if (list) list.push(post)
      else map.set(tag, [post])
    }
  }
  return new Map([...map.entries()].sort(([a], [b]) => a.localeCompare(b)))
}

/**
 * Split items into fixed-size pages (always returning at least one page, `[[]]`, when empty).
 *
 * @param items - Items to paginate.
 * @param pageSize - Positive items per page.
 * @returns Array of pages.
 */
export function paginate<T>(items: readonly T[], pageSize: number): T[][] {
  if (items.length === 0) return [[]]
  const size = Math.max(1, Math.floor(pageSize))
  const pages: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    pages.push(items.slice(i, i + size))
  }
  return pages
}

/**
 * Generate a deterministic XML sitemap using a fresh per-build
 * `@molecule/api-sitemap-xml` provider instance.
 *
 * @param options - Site URL/basePath, items, optional tags, routes, and static paths.
 * @returns XML sitemap string.
 */
export async function buildSitemapXml<TPost extends StaticSitePost>(
  options: BuildSitemapOptions<TPost>,
): Promise<string> {
  const { site, posts, tags, routes = DEFAULT_SITE_ROUTES } = options
  const sitemap = createXmlSitemapProvider({ pretty: options.pretty })
  const seenLocs = new Set<string>()
  const addUnique = (entry: Parameters<typeof sitemap.addUrl>[0]): void => {
    if (seenLocs.has(entry.loc)) return
    seenLocs.add(entry.loc)
    sitemap.addUrl(entry)
  }

  const staticPaths = options.staticPaths ?? [
    { path: '', changefreq: 'daily' as const, priority: 1.0 },
  ]
  for (const entry of staticPaths) {
    if (typeof entry === 'string') {
      addUnique({ loc: absoluteUrl(entry, site.siteUrl, site.basePath) })
    } else {
      addUnique({
        loc: absoluteUrl(entry.path, site.siteUrl, site.basePath),
        ...(entry.changefreq ? { changefreq: entry.changefreq } : {}),
        ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
        ...(entry.lastmod ? { lastmod: entry.lastmod } : {}),
      })
    }
  }

  for (const post of posts) {
    addUnique({
      loc: absoluteUrl(routes.postPath(post.slug), site.siteUrl, site.basePath),
      ...(post.date ? { lastmod: post.date } : {}),
      changefreq: 'monthly',
      priority: 0.8,
    })
  }

  const includeTags = options.includeTags ?? Boolean(tags && tags.size > 0)
  if (includeTags && tags) {
    for (const tag of tags.keys()) {
      addUnique({
        loc: absoluteUrl(routes.tagPath(tag), site.siteUrl, site.basePath),
        changefreq: 'weekly',
        priority: 0.5,
      })
    }
  }

  if (options.extraUrls) {
    for (const extra of options.extraUrls) {
      addUnique(extra)
    }
  }

  return sitemap.generate()
}

/**
 * Generate a deterministic RSS 2.0 XML feed via a fresh `@molecule/api-sitemap-xml` instance.
 *
 * @param options - Site metadata, items, routes, and feed options.
 * @returns RSS 2.0 XML string.
 */
export async function buildRssXml<TPost extends StaticSitePost>(
  options: BuildRssOptions<TPost>,
): Promise<string> {
  const { site, posts, routes = DEFAULT_SITE_ROUTES } = options
  const sitemap = createXmlSitemapProvider({ pretty: options.pretty })
  const siteHome = absoluteUrl('', site.siteUrl, site.basePath)
  const latestDate = options.lastBuildDate ?? posts.find((p) => Boolean(p.date))?.date
  return sitemap.rss({
    title: site.title,
    description: site.description,
    link: siteHome,
    language: options.language ?? 'en-us',
    ...(latestDate ? { lastBuildDate: latestDate } : {}),
    items: posts.map((post) => ({
      title: post.title,
      description: post.description,
      link: absoluteUrl(routes.postPath(post.slug), site.siteUrl, site.basePath),
      ...(post.date ? { pubDate: post.date } : {}),
      categories: [...post.tags],
    })),
  })
}

/**
 * Generate a deterministic Atom XML feed via a fresh `@molecule/api-sitemap-xml` instance.
 *
 * @param options - Site metadata, items, routes, and feed options.
 * @returns Atom XML string.
 */
export async function buildAtomXml<TPost extends StaticSitePost>(
  options: BuildAtomOptions<TPost>,
): Promise<string> {
  const { site, posts, routes = DEFAULT_SITE_ROUTES } = options
  const sitemap = createXmlSitemapProvider({ pretty: options.pretty })
  const siteHome = absoluteUrl('', site.siteUrl, site.basePath)
  const latestDate = options.updated ?? posts.find((p) => Boolean(p.date))?.date
  return sitemap.atom({
    title: site.title,
    subtitle: site.description,
    link: siteHome,
    id: siteHome,
    ...(latestDate ? { updated: latestDate } : {}),
    entries: posts.map((post) => ({
      title: post.title,
      link: absoluteUrl(routes.postPath(post.slug), site.siteUrl, site.basePath),
      ...(post.date ? { updated: post.date } : {}),
      summary: post.description,
      ...(post.html !== undefined ? { content: post.html } : {}),
      categories: [...post.tags],
    })),
  })
}

/**
 * Build a machine-readable `llms.txt` index pointing to each item's Markdown
 * source (when `rawMarkdown` is present and `preferMarkdownLinks` is not
 * `false`) or HTML page URL.
 *
 * @param options - Site metadata, items, routes, and section heading.
 * @returns `llms.txt` Markdown text ending with a newline.
 */
export function buildLlmsTxt<TPost extends StaticSitePost>(
  options: BuildLlmsTxtOptions<TPost>,
): string {
  const { site, posts, routes = DEFAULT_SITE_ROUTES } = options
  const heading = options.sectionHeading ?? 'Posts'
  const preferMd = options.preferMarkdownLinks !== false
  const lines = [
    `# ${site.title}`,
    '',
    `> ${site.description}`,
    '',
    `## ${heading}`,
    '',
    ...posts.map((post) => {
      const targetPath =
        preferMd && post.rawMarkdown !== undefined
          ? routes.postMarkdownPath(post.slug)
          : routes.postPath(post.slug)
      return `- [${post.title}](${absoluteUrl(targetPath, site.siteUrl, site.basePath)}): ${post.description}`
    }),
    '',
  ]
  return lines.join('\n')
}

/**
 * Build a deterministic `posts.json` manifest with absolute URLs resolved via
 * the shared route policy.
 *
 * @param options - Site URL/basePath, items, routes, and optional custom serializer.
 * @returns Pretty-printed JSON string ending with a newline.
 */
export function buildPostsJson<TPost extends StaticSitePost>(
  options: BuildPostsJsonOptions<TPost>,
): string {
  const { site, posts, routes = DEFAULT_SITE_ROUTES, mapItem } = options
  const rows = posts.map((post) => {
    const url = absoluteUrl(routes.postPath(post.slug), site.siteUrl, site.basePath)
    if (mapItem) return mapItem(post, url)
    return {
      slug: post.slug,
      title: post.title,
      ...(post.date !== undefined ? { date: post.date } : {}),
      description: post.description,
      tags: [...post.tags],
      ...(post.readingMinutes !== undefined ? { readingMinutes: post.readingMinutes } : {}),
      url,
    }
  })
  return `${JSON.stringify(rows, null, 2)}\n`
}
