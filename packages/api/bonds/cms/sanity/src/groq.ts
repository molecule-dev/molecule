/**
 * Parameterized GROQ query builders.
 *
 * Every caller-supplied VALUE (content type, ID, slug, locale, filter value)
 * is bound as a `$parameter` and sent as JSON data, so it can never change
 * the query. Field NAMES cannot be parameters in GROQ; they are checked
 * against a strict identifier pattern before they are written into the
 * query, and anything else throws.
 *
 * @module
 */

import type { CmsQueryOptions } from '@molecule/api-cms'

import type { GroqQuery, SanityParamValue } from './types.js'

/** Page size used when `limit` is omitted. */
export const SANITY_DEFAULT_LIMIT = 100

/** The largest accepted `limit`, matching the other CMS bonds. */
export const SANITY_MAX_LIMIT = 1000

/** How many asset IDs one lookup query carries (keeps the GET URL short). */
export const SANITY_ASSET_BATCH_SIZE = 50

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Words GROQ reads as literals or operators, never as field names. */
const GROQ_KEYWORDS: ReadonlySet<string> = new Set([
  'true',
  'false',
  'null',
  'in',
  'match',
  'asc',
  'desc',
])

/** Excludes draft and release-version documents (defense in depth beside the `published` perspective). */
const PUBLISHED_ONLY = '!(_id in path("drafts.**")) && !(_id in path("versions.**"))'

/** Ordering for single-entry reads and lists without `orderBy`: newest change first, then ID. */
const DEFAULT_ORDER = 'order(_updatedAt desc, _id asc)'

/** The asset document types `getAsset()` and asset resolution read. */
const ASSET_PROJECTION =
  '{_id, url, title, originalFilename, mimeType, size, "width": metadata.dimensions.width, "height": metadata.dimensions.height}'

/**
 * Shortens a value for an error message.
 * @param value - The offending value.
 * @returns A JSON rendering of at most 80 characters.
 */
const show = (value: unknown): string => {
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

/**
 * Checks that a value is a field path GROQ reads as plain attribute access:
 * identifiers (letters, digits, `_`, not starting with a digit) joined by
 * `.`, none of them a GROQ keyword.
 * @param path - The field path.
 * @param label - What the path is, for the error message.
 * @returns The path, safe to write into a query.
 * @throws {TypeError} When the path is anything else.
 */
export const assertFieldPath = (path: unknown, label: string): string => {
  if (
    typeof path !== 'string' ||
    !path.split('.').every((segment) => IDENTIFIER.test(segment) && !GROQ_KEYWORDS.has(segment))
  ) {
    throw new TypeError(
      `${label} must be a field name (letters, digits and _, dotted paths allowed), got ${show(path)}.`,
    )
  }
  return path
}

/**
 * Checks that a value is a non-empty string.
 * @param value - The value.
 * @param label - What the value is, for the error message.
 * @returns The string.
 * @throws {TypeError} When the value is not a non-empty string.
 */
export const assertNonEmptyString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string, got ${show(value)}.`)
  }
  return value
}

/**
 * Validates `limit` / `offset` and applies the default page size.
 * @param limit - The requested page size.
 * @param offset - The requested offset.
 * @returns The page size and offset to apply.
 * @throws {RangeError} When either is not a whole number in range.
 */
export const resolvePaging = (
  limit: number | undefined,
  offset: number | undefined,
): { limit: number; offset: number } => {
  const pageSize = limit ?? SANITY_DEFAULT_LIMIT
  const start = offset ?? 0
  if (!Number.isSafeInteger(pageSize) || pageSize < 0 || pageSize > SANITY_MAX_LIMIT) {
    throw new RangeError(
      `limit must be a whole number from 0 to ${SANITY_MAX_LIMIT}, got ${show(limit)}.`,
    )
  }
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + pageSize)) {
    throw new RangeError(`offset must be a whole number of 0 or more, got ${show(offset)}.`)
  }
  return { limit: pageSize, offset: start }
}

/**
 * Builds the `order()` clause for a list.
 * @param orderBy - The requested sort, if any.
 * @returns The clause; ties always break on `_id` so pages are stable.
 * @throws {TypeError} When the field or direction is invalid.
 */
export const orderClause = (orderBy: CmsQueryOptions['orderBy']): string => {
  if (orderBy === undefined) return DEFAULT_ORDER
  const field = assertFieldPath(orderBy.field, 'orderBy.field')
  if (orderBy.direction !== 'asc' && orderBy.direction !== 'desc') {
    throw new TypeError(
      `orderBy.direction must be 'asc' or 'desc', got ${show(orderBy.direction)}.`,
    )
  }
  return `order(${field} ${orderBy.direction}, _id asc)`
}

/** What an entry must match. Each present constraint becomes one `&&` term. */
export interface EntryConstraints {
  /** Required `_type`. */
  contentType?: string
  /** Required `_id`. */
  id?: string
  /** Required slug value. */
  slug?: string
  /** Required locale value. */
  locale?: string
  /** Equality filters (field name → value). */
  filters?: CmsQueryOptions['filters']
  /** Whether drafts may match; when `false`, draft and version IDs are excluded. */
  preview: boolean
}

/** The configured field paths the filter reads slugs and locales from. */
export interface EntryFieldPaths {
  /** The slug field path (already validated). */
  slugField: string
  /** The locale field path (already validated). */
  localeField: string
}

/**
 * Builds the parameterized filter expression (the part inside `*[...]`).
 * @param constraints - What the entry must match.
 * @param paths - Where slugs and locales live.
 * @returns The filter text and its parameters.
 * @throws {TypeError} When a filter key or value is invalid.
 */
export const buildEntryFilter = (
  constraints: EntryConstraints,
  paths: EntryFieldPaths,
): GroqQuery => {
  const terms: string[] = []
  const params: Record<string, SanityParamValue> = {}

  if (constraints.contentType !== undefined) {
    terms.push('_type == $type')
    params.type = constraints.contentType
  }
  if (constraints.id !== undefined) {
    terms.push('_id == $id')
    params.id = constraints.id
  }
  if (constraints.slug !== undefined) {
    terms.push(`${paths.slugField} == $slug`)
    params.slug = constraints.slug
  }
  if (constraints.locale !== undefined) {
    terms.push(`${paths.localeField} == $locale`)
    params.locale = constraints.locale
  }

  const filters = constraints.filters
  if (filters !== undefined) {
    if (typeof filters !== 'object' || filters === null || Array.isArray(filters)) {
      throw new TypeError(
        `filters must be an object of field names to values, got ${show(filters)}.`,
      )
    }
    Object.entries(filters).forEach(([key, value], index) => {
      const field = assertFieldPath(key, 'filters key')
      const valid =
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))
      if (!valid) {
        throw new TypeError(
          `filters.${key} must be a string, a finite number or a boolean, got ${show(value)}.`,
        )
      }
      terms.push(`${field} == $filter_${index}`)
      params[`filter_${index}`] = value
    })
  }

  if (!constraints.preview) terms.push(PUBLISHED_ONLY)
  return { query: terms.join(' && '), params }
}

/**
 * Builds the query for the first entry matching a filter.
 * @param filter - The entry filter.
 * @returns The query; its result is one document or `null`.
 */
export const buildSingleQuery = (filter: GroqQuery): GroqQuery => ({
  query: `*[${filter.query}] | ${DEFAULT_ORDER} [0]`,
  params: filter.params,
})

/**
 * Builds the query for one page of entries plus the total match count.
 * @param filter - The entry filter.
 * @param order - The `order()` clause.
 * @param paging - The validated page size and offset.
 * @param paging.limit - The page size.
 * @param paging.offset - The number of entries to skip.
 * @returns The query; its result is `{ items, total }`.
 */
export const buildListQuery = (
  filter: GroqQuery,
  order: string,
  paging: { limit: number; offset: number },
): GroqQuery => ({
  query:
    `{"items": *[${filter.query}] | ${order} [${paging.offset}...${paging.offset + paging.limit}], ` +
    `"total": count(*[${filter.query}])}`,
  params: filter.params,
})

/**
 * Builds the query for asset documents by ID.
 * @param ids - The asset document IDs.
 * @returns The query; its result is an array of projected asset documents.
 */
export const buildAssetQuery = (ids: string[]): GroqQuery => ({
  query: `*[_id in $ids && _type in ["sanity.imageAsset", "sanity.fileAsset"]]${ASSET_PROJECTION}`,
  params: { ids },
})
