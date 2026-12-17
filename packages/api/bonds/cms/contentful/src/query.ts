/**
 * Contentful collection query builders.
 *
 * Every caller-supplied VALUE is a URL-encoded query parameter value. Field
 * NAMES become parameter names (`fields.<name>` / `sys.<name>`), so they are
 * checked against a strict identifier pattern first: a key can never add an
 * operator (`[ne]`, `[in]`, `[match]`) or a top-level parameter (`select`,
 * `query`, `include`).
 *
 * @module
 */

import type { CmsQueryOptions } from '@molecule/api-cms'

/** Page size used when `limit` is omitted (Contentful's own default). */
export const CONTENTFUL_DEFAULT_LIMIT = 100

/** The largest page Contentful returns. */
export const CONTENTFUL_MAX_LIMIT = 1000

/** How many levels of links Contentful returns in `includes` (1 = directly linked). */
export const CONTENTFUL_INCLUDE_DEPTH = 1

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Ordering for single-entry reads and lists without `orderBy`: newest change first, then ID. */
export const CONTENTFUL_DEFAULT_ORDER = '-sys.updatedAt,sys.id'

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
 * Checks that a value is a field path: identifiers (letters, digits, `_`,
 * not starting with a digit) joined by `.`.
 * @param path - The field path.
 * @param label - What the path is, for the error message.
 * @returns The path, safe to use in a parameter name.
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
 * Maps a `CmsQueryOptions` field name to Contentful's parameter path: `sys.*`
 * and `fields.*` are used as given, anything else is a content field.
 * @param key - The validated field path.
 * @returns The Contentful path, e.g. `fields.category` or `sys.createdAt`.
 */
export const contentfulPath = (key: string): string =>
  key.startsWith('sys.') || key.startsWith('fields.') ? key : `fields.${key}`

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
  const pageSize = limit ?? CONTENTFUL_DEFAULT_LIMIT
  const start = offset ?? 0
  if (!Number.isSafeInteger(pageSize) || pageSize < 0 || pageSize > CONTENTFUL_MAX_LIMIT) {
    throw new RangeError(
      `limit must be a whole number from 0 to ${CONTENTFUL_MAX_LIMIT}, got ${show(limit)}.`,
    )
  }
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + pageSize)) {
    throw new RangeError(`offset must be a whole number of 0 or more, got ${show(offset)}.`)
  }
  return { limit: pageSize, offset: start }
}

/**
 * Builds the `order` parameter.
 * @param orderBy - The requested sort, if any.
 * @returns The value; ties always break on `sys.id` so pages are stable.
 * @throws {TypeError} When the field or direction is invalid.
 */
export const orderParam = (orderBy: CmsQueryOptions['orderBy']): string => {
  if (orderBy === undefined) return CONTENTFUL_DEFAULT_ORDER
  const field = contentfulPath(assertFieldPath(orderBy.field, 'orderBy.field'))
  if (orderBy.direction !== 'asc' && orderBy.direction !== 'desc') {
    throw new TypeError(
      `orderBy.direction must be 'asc' or 'desc', got ${show(orderBy.direction)}.`,
    )
  }
  return `${orderBy.direction === 'desc' ? '-' : ''}${field},sys.id`
}

/**
 * Adds equality filters as `fields.<name>=<value>` (or `sys.<name>=<value>`)
 * parameters.
 * @param query - The parameters to add to.
 * @param filters - The filters, if any.
 * @throws {TypeError} When a filter key or value is invalid.
 */
export const appendFilters = (
  query: URLSearchParams,
  filters: CmsQueryOptions['filters'],
): void => {
  if (filters === undefined) return
  if (typeof filters !== 'object' || filters === null || Array.isArray(filters)) {
    throw new TypeError(`filters must be an object of field names to values, got ${show(filters)}.`)
  }
  for (const [key, value] of Object.entries(filters)) {
    const path = contentfulPath(assertFieldPath(key, 'filters key'))
    const valid =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    if (!valid) {
      throw new TypeError(
        `filters.${key} must be a string, a finite number or a boolean, got ${show(value)}.`,
      )
    }
    if (query.has(path)) {
      throw new TypeError(`filters.${key} filters ${path} a second time; give each field once.`)
    }
    query.append(path, String(value))
  }
}
