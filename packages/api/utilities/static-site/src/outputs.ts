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

import type { AtomAuthor } from '@molecule/api-sitemap'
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

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const RFC3339_RE = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([Zz]|[+-]\d{2}:\d{2})$/
const TIME_COMPONENT_RE = /(?:T|\s)\d{1,2}:\d{2}/i
const EXPLICIT_TIMEZONE_RE =
  /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|UT|EST|EDT|CST|CDT|MST|MDT|PST|PDT)\b)\s*$/i
const DETERMINISTIC_EPOCH_RFC3339 = '1970-01-01T00:00:00Z'

/**
 * Normalize a `Date` or date/datetime string into an RFC 3339 timestamp
 * compliant with Atom (RFC 4287 section 3.3).
 *
 * Date-only strings (`YYYY-MM-DD`) are normalized to UTC midnight
 * (`YYYY-MM-DDT00:00:00Z`). Invalid dates and timezone-less datetimes throw
 * `RangeError`.
 *
 * @param value - Date instance or date/datetime string.
 * @returns RFC 3339 timestamp string.
 */
export function normalizeAtomTimestamp(value: string | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new RangeError('Invalid Atom updated date: Date instance is NaN')
    }
    return value.toISOString().replace(/\.000Z$/, 'Z')
  }
  const trimmed = String(value).trim()
  if (!trimmed) {
    throw new RangeError('Invalid Atom updated date: empty date string')
  }
  const dateOnly = DATE_ONLY_RE.exec(trimmed)
  if (dateOnly) {
    const iso = `${trimmed}T00:00:00Z`
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(`${trimmed}T`)) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
    return iso
  }
  const rfc3339 = RFC3339_RE.exec(trimmed)
  if (rfc3339) {
    const [, datePart, timePart, tzPart] = rfc3339
    const normalizedTz = tzPart!.toUpperCase()
    const normalized = `${datePart}T${timePart}${normalizedTz}`
    const parsed = new Date(normalized)
    if (Number.isNaN(parsed.getTime())) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
    return normalized
  }
  if (TIME_COMPONENT_RE.test(trimmed) && !EXPLICIT_TIMEZONE_RE.test(trimmed)) {
    throw new RangeError(
      `Ambiguous Atom updated datetime "${trimmed}": include an explicit timezone (for example Z or +00:00)`,
    )
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
  }
  return parsed.toISOString().replace(/\.000Z$/, 'Z')
}

/**
 * Resolve compliant RFC 4287 Atom author metadata from an explicit option or
 * site fallback.
 *
 * @param author - Optional author string or `AtomAuthor`.
 * @param fallbackName - Fallback author name (typically `site.title`).
 * @returns Valid `AtomAuthor` with non-empty `name`.
 */
function resolveAtomAuthor(
  author: AtomAuthor | string | undefined,
  fallbackName: string,
): AtomAuthor {
  const safeFallback = fallbackName.trim() || 'Static Site'
  if (typeof author === 'string') {
    return { name: author.trim() || safeFallback }
  }
  if (author && typeof author === 'object') {
    const name = typeof author.name === 'string' ? author.name.trim() : ''
    const email = typeof author.email === 'string' ? author.email.trim() || undefined : undefined
    const uri = typeof author.uri === 'string' ? author.uri.trim() || undefined : undefined
    return {
      name: name || safeFallback,
      ...(email ? { email } : {}),
      ...(uri ? { uri } : {}),
    }
  }
  return { name: safeFallback }
}

/**
 * Extract optional per-entry author metadata when supplied on a post item.
 *
 * @param raw - Optional `post.author` field.
 * @returns Valid `AtomAuthor` or `undefined`.
 */
function extractPostAuthor(raw: unknown): AtomAuthor | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? { name: trimmed } : undefined
  }
  if (raw && typeof raw === 'object' && 'name' in raw) {
    const candidate = raw as Partial<AtomAuthor>
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
    if (!name) return undefined
    const email =
      typeof candidate.email === 'string' ? candidate.email.trim() || undefined : undefined
    const uri = typeof candidate.uri === 'string' ? candidate.uri.trim() || undefined : undefined
    return {
      name,
      ...(email ? { email } : {}),
      ...(uri ? { uri } : {}),
    }
  }
  return undefined
}

/**
 * Generate a deterministic, RFC 4287 compliant Atom XML feed via a fresh
 * `@molecule/api-sitemap-xml` instance.
 *
 * Always includes feed-level `<author><name>...</name></author>` metadata and
 * RFC 3339 `<updated>` timestamps on both the feed and every entry.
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
  const normalizedPostDates = posts.map((post) =>
    post.date !== undefined && post.date.trim() !== ''
      ? normalizeAtomTimestamp(post.date)
      : undefined,
  )

  let latestPostTimestamp: string | undefined
  let latestPostMs = -Infinity
  for (const ts of normalizedPostDates) {
    if (!ts) continue
    const ms = Date.parse(ts)
    if (ms > latestPostMs) {
      latestPostMs = ms
      latestPostTimestamp = ts
    }
  }

  const feedUpdated =
    options.updated !== undefined
      ? normalizeAtomTimestamp(options.updated)
      : (latestPostTimestamp ?? DETERMINISTIC_EPOCH_RFC3339)

  return sitemap.atom({
    title: site.title,
    subtitle: site.description,
    link: siteHome,
    id: siteHome,
    author: resolveAtomAuthor(options.author, site.title),
    updated: feedUpdated,
    entries: posts.map((post, idx) => {
      const entryAuthor = extractPostAuthor(post.author)
      return {
        title: post.title,
        link: absoluteUrl(routes.postPath(post.slug), site.siteUrl, site.basePath),
        updated: normalizedPostDates[idx] ?? feedUpdated,
        summary: post.description,
        ...(entryAuthor ? { author: entryAuthor } : {}),
        ...(post.html !== undefined ? { content: post.html } : {}),
        categories: [...post.tags],
      }
    }),
  })
}

/**
 * Build a machine-readable `llms.txt` index pointing to each item's emitted
 * Markdown source (when `preferMarkdownLinks` is not `false` and the Markdown
 * copy was emitted) or HTML page URL.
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
  const hasMd = options.hasMarkdownCopy ?? ((post: TPost) => post.rawMarkdown !== undefined)
  const lines = [
    `# ${site.title}`,
    '',
    `> ${site.description}`,
    '',
    `## ${heading}`,
    '',
    ...posts.map((post) => {
      const targetPath =
        preferMd && hasMd(post) ? routes.postMarkdownPath(post.slug) : routes.postPath(post.slug)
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
