/**
 * Content provider for markdown files with YAML front matter: `---` fences,
 * a YAML mapping, `---`, then the markdown body. Reads one file or a whole
 * directory into `ContentRecord`s and fails loudly on anything malformed.
 *
 * @module
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

import { parse as parseYaml, YAMLParseError } from 'yaml'

import type {
  ContentProvider,
  ContentReadOptions,
  ContentRecord,
  ContentSource,
  ContentValidationError,
} from '@molecule/api-content'

import type { MarkdownContentConfig } from './types.js'

/** A slug: lowercase letters, digits and hyphens; starts with a letter or digit. */
export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/

const FENCE = '---'

/**
 * Builds the error every malformed file raises, shaped exactly as
 * `@molecule/api-content` documents it (`code`, `path`, `reason`, `line?`).
 *
 * @param path - The offending file.
 * @param reason - What was wrong, one sentence.
 * @param line - The 1-based line when known.
 * @returns The error, ready to throw.
 */
export function contentError(path: string, reason: string, line?: number): ContentValidationError {
  const where = line ? `${path}:${line}` : path
  const error = new Error(`${where}: ${reason}`) as ContentValidationError
  error.name = 'ContentValidationError'
  error.code = 'CONTENT_VALIDATION'
  error.path = path
  error.reason = reason
  if (line) error.line = line
  return error
}

/**
 * Splits a file into its front matter (raw YAML text) and body. A file with
 * no opening fence has no front matter and is all body.
 *
 * @param source - The file's text.
 * @param path - For the error.
 * @returns The raw YAML (or `null`), the body, and the body's first line number.
 * @throws {ContentValidationError} When the opening fence has no closing fence.
 */
export function splitFrontMatter(
  source: string,
  path: string,
): { yaml: string | null; body: string; bodyLine: number } {
  const text = source.replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== FENCE) return { yaml: null, body: text, bodyLine: 1 }
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === FENCE)
  if (end === -1) throw contentError(path, 'front matter opened with --- but never closed', 1)
  const yaml = lines.slice(1, end).join('\n')
  let bodyStart = end + 1
  if (lines[bodyStart] === '') bodyStart++
  return { yaml, body: lines.slice(bodyStart).join('\n'), bodyLine: bodyStart + 1 }
}

/**
 * Parses the raw YAML into a plain object, or throws with the YAML line.
 *
 * @param yaml - Raw YAML text (may be empty).
 * @param path - For the error.
 * @returns The mapping, `{}` when the YAML is empty.
 * @throws {ContentValidationError} On a YAML error or a non-mapping document.
 */
export function parseFrontMatter(yaml: string, path: string): Record<string, unknown> {
  if (!yaml.trim()) return {}
  let value: unknown
  try {
    value = parseYaml(yaml)
  } catch (error) {
    const line = error instanceof YAMLParseError ? (error.linePos?.[0]?.line ?? 0) + 1 : undefined
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error)
    throw contentError(path, `front matter is not valid YAML: ${message}`, line)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw contentError(path, 'front matter must be a YAML mapping (key: value lines)', 2)
  return value as Record<string, unknown>
}

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i

const RFC2822_DATE_RE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(GMT|UTC|[+-]\d{4})$/i

const RFC2822_MONTHS: Readonly<Record<string, number>> = {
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

/**
 * Checks whether `(year, month, day)` is a real Gregorian calendar date,
 * rejecting impossible dates such as February 31, non-leap February 29,
 * month 00/13, or day 00.
 *
 * @param year - Four-digit Gregorian year.
 * @param month - 1-based month (`1..12`).
 * @param day - 1-based day of month.
 * @returns `true` when the date exists on the Gregorian calendar.
 */
export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (month < 1 || month > 12 || day < 1) return false
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const maxDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!
  return day <= maxDays
}

/**
 * Parses a timezone suffix (`Z`, `GMT`, `UTC`, or `[+-]HH:?MM`) into signed
 * offset minutes, or returns `null` when out of bounds.
 *
 * @param rawTz - Timezone suffix token.
 * @returns Signed offset in minutes, or `null` when invalid.
 */
function parseTimezoneOffsetMinutes(rawTz: string): number | null {
  const upper = rawTz.toUpperCase()
  if (upper === 'Z' || upper === 'GMT' || upper === 'UTC') return 0
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(upper)
  if (!match) return null
  const sign = match[1] === '-' ? -1 : 1
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) return null
  return sign * (hours * 60 + minutes)
}

/**
 * Constructs a UTC `Date` from pre-validated calendar and time components
 * without JS `Date.UTC` two-digit year remapping.
 *
 * @param year - Full year.
 * @param month - 1-based month.
 * @param day - 1-based day.
 * @param hour - Hour (`0..23`).
 * @param minute - Minute (`0..59`).
 * @param second - Second (`0..59`).
 * @param ms - Milliseconds (`0..999`).
 * @param offsetMinutes - Signed timezone offset in minutes east of UTC.
 * @returns The UTC `Date` instance.
 */
function buildUtcDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0,
  offsetMinutes = 0,
): Date {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  if (offsetMinutes !== 0) {
    date.setTime(date.getTime() - offsetMinutes * 60_000)
  }
  return date
}

/**
 * Validates and normalizes a front-matter date (`YYYY-MM-DD`, ISO-8601
 * timestamp with optional offset, RFC-2822 timestamp, or `Date`) to ISO-8601,
 * or throws a `ContentValidationError` naming `path`.
 *
 * Rejects impossible calendar dates (such as `2026-02-31`, `2025-02-29`,
 * month `13`, or day `00`) before normalization so JavaScript `Date` can never
 * silently roll them over to another month.
 *
 * @param raw - The raw front-matter value.
 * @param path - The offending file path, for the error.
 * @param field - The field name, for the error.
 * @returns The normalized ISO-8601 string, or `undefined` when absent or empty.
 */
function normalizeDate(raw: unknown, path: string, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime()))
      throw contentError(path, `${field} is not a date: ${JSON.stringify(raw)}`)
    return raw.toISOString()
  }
  if (typeof raw !== 'string')
    throw contentError(path, `${field} is not a date: ${JSON.stringify(raw)}`)
  const trimmed = raw.trim()
  if (!trimmed) throw contentError(path, `${field} is not a date: ${JSON.stringify(raw)}`)

  const isoMatch = ISO_DATE_RE.exec(trimmed)
  if (isoMatch) {
    const year = Number(isoMatch[1])
    const month = Number(isoMatch[2])
    const day = Number(isoMatch[3])
    if (!isValidCalendarDate(year, month, day)) {
      throw contentError(path, `${field} is not a valid calendar date: ${JSON.stringify(raw)}`)
    }
    if (isoMatch[4] === undefined) {
      return buildUtcDate(year, month, day).toISOString()
    }
    const hour = Number(isoMatch[4])
    const minute = Number(isoMatch[5])
    const second = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0
    if (hour > 23 || minute > 59 || second > 59) {
      throw contentError(path, `${field} has an invalid time component: ${JSON.stringify(raw)}`)
    }
    const ms = isoMatch[7] !== undefined ? Number(isoMatch[7].slice(0, 3).padEnd(3, '0')) : 0
    if (isoMatch[8] !== undefined) {
      const offsetMinutes = parseTimezoneOffsetMinutes(isoMatch[8])
      if (offsetMinutes === null) {
        throw contentError(path, `${field} has an invalid timezone offset: ${JSON.stringify(raw)}`)
      }
      return buildUtcDate(year, month, day, hour, minute, second, ms, offsetMinutes).toISOString()
    }
    const local = new Date(0)
    local.setFullYear(year, month - 1, day)
    local.setHours(hour, minute, second, ms)
    if (Number.isNaN(local.getTime()))
      throw contentError(path, `${field} is not a date: ${JSON.stringify(raw)}`)
    return local.toISOString()
  }

  const rfcMatch = RFC2822_DATE_RE.exec(trimmed)
  if (rfcMatch) {
    const day = Number(rfcMatch[1])
    const month = RFC2822_MONTHS[rfcMatch[2]!.toLowerCase()]!
    const year = Number(rfcMatch[3])
    if (!isValidCalendarDate(year, month, day)) {
      throw contentError(path, `${field} is not a valid calendar date: ${JSON.stringify(raw)}`)
    }
    const hour = Number(rfcMatch[4])
    const minute = Number(rfcMatch[5])
    const second = rfcMatch[6] !== undefined ? Number(rfcMatch[6]) : 0
    if (hour > 23 || minute > 59 || second > 59) {
      throw contentError(path, `${field} has an invalid time component: ${JSON.stringify(raw)}`)
    }
    const offsetMinutes = parseTimezoneOffsetMinutes(rfcMatch[7]!)
    if (offsetMinutes === null) {
      throw contentError(path, `${field} has an invalid timezone offset: ${JSON.stringify(raw)}`)
    }
    return buildUtcDate(year, month, day, hour, minute, second, 0, offsetMinutes).toISOString()
  }

  throw contentError(path, `${field} is not a date: ${JSON.stringify(raw)}`)
}

/**
 * Creates a content provider for front-matter markdown files.
 *
 * @param config - Provider configuration; every field has a default.
 * @returns A `ContentProvider` for `@molecule/api-content`.
 */
export function createProvider(config: MarkdownContentConfig = {}): ContentProvider {
  const extensions = (config.extensions ?? ['.md', '.markdown']).map((e) => e.toLowerCase())
  const recursive = config.recursive ?? true
  const slugFrom = config.slugFrom ?? 'frontMatter'
  const draftField = config.draftField ?? 'draft'
  const dateField = config.dateField ?? 'date'

  const parse = (input: ContentSource, options: ContentReadOptions = {}): ContentRecord => {
    const { path, source } = input
    const { yaml, body } = splitFrontMatter(source, path)
    const frontMatter = yaml === null ? {} : parseFrontMatter(yaml, path)

    for (const field of options.requiredFields ?? []) {
      const v = frontMatter[field]
      if (v === undefined || v === null || (typeof v === 'string' && !v.trim()))
        throw contentError(path, `required front-matter field "${field}" is missing or empty`)
    }

    const fromFile = basename(path, extname(path)).toLowerCase()
    const fmSlug = frontMatter.slug
    let slug = fromFile
    if (slugFrom === 'frontMatter' && fmSlug !== undefined) {
      if (typeof fmSlug !== 'string') throw contentError(path, 'slug must be a string')
      slug = fmSlug
    }
    if (!SLUG_RE.test(slug))
      throw contentError(
        path,
        `slug "${slug}" is not lowercase letters, digits and hyphens starting with a letter or digit`,
      )

    const draftRaw = frontMatter[draftField]
    if (draftRaw !== undefined && typeof draftRaw !== 'boolean')
      throw contentError(path, `${draftField} must be true or false`)
    const draft = draftRaw === true

    const record: ContentRecord = { slug, path, frontMatter, body, draft }
    const date = normalizeDate(frontMatter[dateField], path, dateField)
    if (date !== undefined) record.date = date
    if (typeof frontMatter.title === 'string') record.title = frontMatter.title
    return record
  }

  const listFiles = async (dir: string): Promise<string[]> => {
    const out: string[] = []
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (recursive) out.push(...(await listFiles(full)))
      } else if (extensions.includes(extname(entry.name).toLowerCase())) out.push(full)
    }
    return out
  }

  const readDirectory = async (
    dir: string,
    options: ContentReadOptions = {},
  ): Promise<ContentRecord[]> => {
    const info = await stat(dir).catch((error: unknown) => {
      throw contentError(dir, `content directory cannot be read: ${(error as Error).message}`)
    })
    if (!info.isDirectory()) throw contentError(dir, 'content path is not a directory')
    const files = (await listFiles(dir)).sort()
    const records: ContentRecord[] = []
    const seen = new Map<string, string>()
    for (const path of files) {
      const source = await readFile(path, 'utf8')
      const record = parse({ source, path }, options)
      const other = seen.get(record.slug)
      if (other) throw contentError(path, `slug "${record.slug}" is already used by ${other}`)
      seen.set(record.slug, path)
      if (record.draft && !options.includeDrafts) continue
      records.push(record)
    }
    return records.sort((a, b) => {
      const da = a.date ?? ''
      const db = b.date ?? ''
      if (da !== db) return da < db ? 1 : -1
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0
    })
  }

  return { name: 'markdown', parse, readDirectory }
}

/** The default provider: `.md`/`.markdown`, recursive, slug from front matter then file name. */
export const provider: ContentProvider = createProvider()
