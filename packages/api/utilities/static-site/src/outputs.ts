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
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-](\d{2}):(\d{2}))$/
const YMD_ANY_RE = /(?:^|[\s,])(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[Tt\s,])/
const MDY_SLASH_RE = /(?:^|[\s,])(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:$|[\s,])/
const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}
const MONTH_DAY_YEAR_RE =
  /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s-]+(\d{1,2}),?[\s-]+(\d{4})\b/i
const DAY_MONTH_YEAR_RE =
  /\b(\d{1,2})[\s-]+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s-]+(\d{4})\b/i
const YEAR_MONTH_DAY_NAME_RE =
  /\b(\d{4})[\s-]+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s-]+(\d{1,2})\b/i
const TIME_COMPONENT_RE = /(?:T|\s)(\d{1,2}):(\d{2})(?::(\d{2}))?/i
const NUMERIC_TZ_OFFSET_RE = /([+-])(\d{2}):?(\d{2})\s*$/
const EXPLICIT_TIMEZONE_RE =
  /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|UT|EST|EDT|CST|CDT|MST|MDT|PST|PDT)\b)\s*$/i
const DETERMINISTIC_EPOCH_RFC3339 = '1970-01-01T00:00:00Z'

/**
 * Verify that `(year, month, day)` is a real Gregorian calendar date without
 * JavaScript `Date` rollover (for example rejecting `2026-02-30` and `2026-04-31`).
 *
 * @param year - Four-digit calendar year.
 * @param month - 1-indexed calendar month (`1..12`).
 * @param day - 1-indexed day of month (`1..31`).
 * @returns `true` when the date exists on the calendar.
 */
function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const check = new Date(0)
  check.setUTCFullYear(year, month - 1, day)
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  )
}

/**
 * Normalize a `Date` or date/datetime string into an RFC 3339 timestamp
 * compliant with Atom (RFC 4287 section 3.3).
 *
 * Date-only strings (`YYYY-MM-DD`) are normalized to UTC midnight
 * (`YYYY-MM-DDT00:00:00Z`). Non-existent calendar dates (such as `2026-02-30`
 * or `2026-04-31`), invalid dates, and timezone-less datetimes throw `RangeError`.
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
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    if (!isValidCalendarDate(year, month, day)) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
    return `${trimmed}T00:00:00Z`
  }
  const rfc3339 = RFC3339_RE.exec(trimmed)
  if (rfc3339) {
    const [
      ,
      yearStr,
      monthStr,
      dayStr,
      hourStr,
      minStr,
      secStr,
      fracStr,
      tzPart,
      tzHourStr,
      tzMinStr,
    ] = rfc3339
    const year = Number(yearStr)
    const month = Number(monthStr)
    const day = Number(dayStr)
    const hour = Number(hourStr)
    const minute = Number(minStr)
    const second = Number(secStr)
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
    if (
      tzHourStr !== undefined &&
      tzMinStr !== undefined &&
      (Number(tzHourStr) > 23 || Number(tzMinStr) > 59)
    ) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
    const normalizedTz = tzPart!.toUpperCase()
    const frac = fracStr !== undefined ? `.${fracStr}` : ''
    const normalized = `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minStr}:${secStr}${frac}${normalizedTz}`
    const parsed = new Date(normalized)
    if (Number.isNaN(parsed.getTime())) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
    return normalized
  }
  const timeMatch = TIME_COMPONENT_RE.exec(trimmed)
  if (timeMatch) {
    if (!EXPLICIT_TIMEZONE_RE.test(trimmed)) {
      throw new RangeError(
        `Ambiguous Atom updated datetime "${trimmed}": include an explicit timezone (for example Z or +00:00)`,
      )
    }
    const hour = Number(timeMatch[1])
    const minute = Number(timeMatch[2])
    const second = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0
    if (hour > 23 || minute > 59 || second > 59) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
  }
  const tzOffsetMatch = NUMERIC_TZ_OFFSET_RE.exec(trimmed)
  if (tzOffsetMatch && (Number(tzOffsetMatch[2]) > 23 || Number(tzOffsetMatch[3]) > 59)) {
    throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
  }
  const ymdAny = YMD_ANY_RE.exec(trimmed)
  if (ymdAny && !isValidCalendarDate(Number(ymdAny[1]), Number(ymdAny[2]), Number(ymdAny[3]))) {
    throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
  }
  const mdySlash = MDY_SLASH_RE.exec(trimmed)
  if (mdySlash) {
    const rawYear = mdySlash[3]!
    const year =
      rawYear.length === 2
        ? Number(rawYear) >= 50
          ? 1900 + Number(rawYear)
          : 2000 + Number(rawYear)
        : Number(rawYear)
    if (!isValidCalendarDate(year, Number(mdySlash[1]), Number(mdySlash[2]))) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
  }
  const monthDayYear = MONTH_DAY_YEAR_RE.exec(trimmed)
  if (monthDayYear) {
    const month = MONTH_NAMES[monthDayYear[1]!.toLowerCase()]!
    if (!isValidCalendarDate(Number(monthDayYear[3]), month, Number(monthDayYear[2]))) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
  }
  const dayMonthYear = DAY_MONTH_YEAR_RE.exec(trimmed)
  if (dayMonthYear) {
    const month = MONTH_NAMES[dayMonthYear[2]!.toLowerCase()]!
    if (!isValidCalendarDate(Number(dayMonthYear[3]), month, Number(dayMonthYear[1]))) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
  }
  const yearMonthDayName = YEAR_MONTH_DAY_NAME_RE.exec(trimmed)
  if (yearMonthDayName) {
    const month = MONTH_NAMES[yearMonthDayName[2]!.toLowerCase()]!
    if (!isValidCalendarDate(Number(yearMonthDayName[1]), month, Number(yearMonthDayName[3]))) {
      throw new RangeError(`Invalid Atom updated date: "${trimmed}"`)
    }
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
 * copy was emitted) or emitted HTML page URL. Items with neither an emitted
 * Markdown copy (when preferred) nor an emitted HTML page are omitted.
 *
 * @param options - Site metadata, items, routes, emission predicates, and section heading.
 * @returns `llms.txt` Markdown text ending with a newline.
 */
export function buildLlmsTxt<TPost extends StaticSitePost>(
  options: BuildLlmsTxtOptions<TPost>,
): string {
  const { site, posts, routes = DEFAULT_SITE_ROUTES } = options
  const heading = options.sectionHeading ?? 'Posts'
  const preferMd = options.preferMarkdownLinks !== false
  const hasMd = options.hasMarkdownCopy ?? ((post: TPost) => post.rawMarkdown !== undefined)
  const hasHtml = options.hasHtmlPage ?? ((post: TPost) => post.html !== undefined)
  const itemLines: string[] = []
  for (const post of posts) {
    if (preferMd && hasMd(post)) {
      const targetPath = routes.postMarkdownPath(post.slug)
      itemLines.push(
        `- [${post.title}](${absoluteUrl(targetPath, site.siteUrl, site.basePath)}): ${post.description}`,
      )
    } else if (hasHtml(post)) {
      const targetPath = routes.postPath(post.slug)
      itemLines.push(
        `- [${post.title}](${absoluteUrl(targetPath, site.siteUrl, site.basePath)}): ${post.description}`,
      )
    }
  }
  const lines = [`# ${site.title}`, '', `> ${site.description}`, '']
  if (itemLines.length > 0) {
    lines.push(`## ${heading}`, '', ...itemLines, '')
  }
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
