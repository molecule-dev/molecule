/**
 * Ghost Content API query builders: resource names, NQL filters, order and
 * paging.
 *
 * Every caller-supplied VALUE becomes an NQL quoted string (or a bare
 * `true` / `false`), escaped by the rules of Ghost's NQL lexer: inside
 * `'…'` only `'` and `"` are special, and each is written `\'` / `\"`. Field
 * NAMES become NQL properties, so they are checked against a strict pattern
 * first: a key can never add an operator (`:-`, `:>`, `:~`, `:[…]`) or a
 * clause (`+`, `,`, `(`).
 *
 * @module
 */

import type { CmsQueryOptions } from '@molecule/api-cms'

import type { GhostResource } from './types.js'

/** The Content API resources the bond reads, in the order `getEntry()` searches them. */
export const GHOST_RESOURCES: readonly GhostResource[] = ['posts', 'pages', 'tags', 'authors']

/** Page size used when `limit` is omitted. */
export const GHOST_DEFAULT_LIMIT = 100

/** The largest `limit` the bond accepts (the `CmsQueryOptions` contract). */
export const GHOST_MAX_LIMIT = 1000

/** The largest page one Content API request returns; bigger pages take several requests. */
export const GHOST_MAX_PAGE_SIZE = 100

/** Ordering for lists without `orderBy`: most recently updated first, then ID. */
export const GHOST_DEFAULT_ORDER = 'updated_at desc,id asc'

/** Fields Ghost stores as booleans; their values are sent as bare `true` / `false`. */
const BOOLEAN_FIELDS: ReadonlySet<string> = new Set(['featured'])

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A language tag that maps onto a Ghost internal tag slug (`hash-<tag>`). */
const LOCALE_TAG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
 * Whether a value names one of the resources the bond reads.
 * @param value - Any value.
 * @returns `true` for `posts`, `pages`, `tags` or `authors`.
 */
export const isGhostResource = (value: unknown): value is GhostResource =>
  GHOST_RESOURCES.some((resource) => resource === value)

/**
 * Checks that a content type names a Ghost Content API resource.
 * @param value - The content type.
 * @param label - What the value is, for the error message.
 * @returns The resource.
 * @throws {TypeError} When the value is anything else (including singular
 *   forms such as `post`).
 */
export const assertResource = (value: unknown, label: string): GhostResource => {
  if (!isGhostResource(value)) {
    throw new TypeError(
      `${label} must be a Ghost Content API resource — ${GHOST_RESOURCES.map((resource) => `'${resource}'`).join(', ')} — got ${show(value)}.`,
    )
  }
  return value
}

/**
 * Checks that a value is a field path: identifiers (letters, digits, `_`,
 * not starting with a digit) joined by `.`, e.g. `featured` or `tags.slug`.
 * @param path - The field path.
 * @param label - What the path is, for the error message.
 * @returns The path, safe to use as an NQL property or order field.
 * @throws {TypeError} When the path is anything else.
 */
export const assertFieldPath = (path: unknown, label: string): string => {
  if (typeof path !== 'string' || !path.split('.').every((segment) => IDENTIFIER.test(segment))) {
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
 * Whether NQL can carry a string as a quoted value. NQL's quoted string needs
 * at least one character, and a backslash right before the closing quote
 * would escape that quote, so an empty string and a string ending in `\`
 * cannot be expressed.
 * @param value - The string.
 * @returns `true` when `quoteNql()` accepts it.
 */
export const canQuoteNql = (value: string): boolean => value !== '' && !value.endsWith('\\')

/**
 * Writes a string as an NQL quoted value: `'…'` with every `'` and `"`
 * backslash-escaped, which Ghost's NQL lexer reads back as the exact string.
 * @param value - The string.
 * @param label - What the value is, for the error message.
 * @returns The quoted value, safe to place after `<property>:`.
 * @throws {TypeError} When the string is empty or ends with a backslash.
 */
export const quoteNql = (value: string, label: string): string => {
  if (value === '') {
    throw new TypeError(
      `${label} is an empty string, which Ghost's filter language (NQL) cannot match. Omit it or give a non-empty value.`,
    )
  }
  if (value.endsWith('\\')) {
    throw new TypeError(
      `${label} ends with a backslash, which Ghost's filter language (NQL) cannot express in a quoted value.`,
    )
  }
  return `'${value.replace(/['"]/g, '\\$&')}'`
}

/**
 * Writes one equality filter value. Booleans are bare `true` / `false`;
 * strings and numbers are quoted strings (the database compares a quoted
 * number to a numeric column by value). `featured` also accepts the strings
 * `'true'` / `'false'`, as a query parameter carries them, because a quoted
 * `'true'` compared to a boolean column silently matches the wrong posts.
 * @param key - The validated field path.
 * @param value - The value.
 * @returns The NQL value.
 * @throws {TypeError} When the value is not a string, finite number or
 *   boolean, a boolean field gets anything but a boolean, or a string cannot
 *   be quoted.
 */
const nqlValue = (key: string, value: unknown): string => {
  const label = `filters.${key}`
  if (BOOLEAN_FIELDS.has(key)) {
    if (value === true || value === 'true') return 'true'
    if (value === false || value === 'false') return 'false'
    throw new TypeError(
      `${label} must be true or false (a Ghost boolean field), got ${show(value)}.`,
    )
  }
  if (typeof value === 'boolean') return String(value)
  if (typeof value === 'number' && Number.isFinite(value)) return quoteNql(String(value), label)
  if (typeof value === 'string') return quoteNql(value, label)
  throw new TypeError(
    `${label} must be a string, a finite number or a boolean, got ${show(value)}.`,
  )
}

/**
 * Builds one `<field>:<value>` NQL clause per equality filter.
 * @param filters - The filters, if any.
 * @returns The clauses, to be joined with `+` (AND).
 * @throws {TypeError} When `filters` is not an object, or a key or value is invalid.
 */
export const filterClauses = (filters: CmsQueryOptions['filters']): string[] => {
  if (filters === undefined) return []
  if (!isRecord(filters)) {
    throw new TypeError(`filters must be an object of field names to values, got ${show(filters)}.`)
  }
  return Object.entries(filters).map(([key, value]) => {
    const path = assertFieldPath(key, 'filters key')
    return `${path}:${nqlValue(path, value)}`
  })
}

/**
 * Builds the NQL clause that selects one language under Ghost's
 * multi-language convention (an internal tag `#<locale>`, slug `hash-<locale>`).
 * @param locale - The language tag, e.g. `de` or `pt-BR`.
 * @returns The clause, e.g. `tag:'hash-pt-br'`.
 * @throws {TypeError} When the locale cannot be a tag slug.
 */
export const localeTagClause = (locale: string): string => {
  if (!LOCALE_TAG.test(locale)) {
    throw new TypeError(
      `locale must be a language tag such as de or pt-BR (letters, digits and -) to match a Ghost #<locale> internal tag, got ${show(locale)}.`,
    )
  }
  return `tag:${quoteNql(`hash-${locale.toLowerCase()}`, 'locale')}`
}

/**
 * Builds the `order` parameter.
 * @param orderBy - The requested sort, if any.
 * @returns The value; ties always break on `id` so pages are stable.
 * @throws {TypeError} When `orderBy`, its field or its direction is invalid.
 */
export const orderParam = (orderBy: CmsQueryOptions['orderBy']): string => {
  if (orderBy === undefined) return GHOST_DEFAULT_ORDER
  if (!isRecord(orderBy)) {
    throw new TypeError(`orderBy must be { field, direction }, got ${show(orderBy)}.`)
  }
  const field = assertFieldPath(orderBy.field, 'orderBy.field')
  if (orderBy.direction !== 'asc' && orderBy.direction !== 'desc') {
    throw new TypeError(
      `orderBy.direction must be 'asc' or 'desc', got ${show(orderBy.direction)}.`,
    )
  }
  return field === 'id' ? `id ${orderBy.direction}` : `${field} ${orderBy.direction},id asc`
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
  const pageSize = limit ?? GHOST_DEFAULT_LIMIT
  const start = offset ?? 0
  if (!Number.isSafeInteger(pageSize) || pageSize < 0 || pageSize > GHOST_MAX_LIMIT) {
    throw new RangeError(
      `limit must be a whole number from 0 to ${GHOST_MAX_LIMIT}, got ${show(limit)}.`,
    )
  }
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + pageSize)) {
    throw new RangeError(`offset must be a whole number of 0 or more, got ${show(offset)}.`)
  }
  return { limit: pageSize, offset: start }
}

/**
 * Plans the Content API pages (`limit` + `page`) that cover the entries
 * `offset` to `offset + limit - 1`. Ghost pages by page number, not offset,
 * and returns at most 100 records per request: the plan uses the smallest
 * page size that holds the whole window in one page, and 100-record pages
 * when no single page can. `limit: 0` reads one record, for the total only.
 * @param offset - The first entry wanted (0-based).
 * @param limit - How many entries are wanted.
 * @returns The page size and the first and last page numbers (1-based).
 */
export const planPages = (
  offset: number,
  limit: number,
): { size: number; firstPage: number; lastPage: number } => {
  if (limit === 0) return { size: 1, firstPage: 1, lastPage: 1 }
  const last = offset + limit - 1
  for (let size = limit; size <= GHOST_MAX_PAGE_SIZE; size++) {
    const page = Math.floor(offset / size)
    if (page === Math.floor(last / size)) return { size, firstPage: page + 1, lastPage: page + 1 }
  }
  const size = Math.min(limit, GHOST_MAX_PAGE_SIZE)
  return {
    size,
    firstPage: Math.floor(offset / size) + 1,
    lastPage: Math.floor(last / size) + 1,
  }
}
