/**
 * Strapi REST query builders.
 *
 * Every caller-supplied VALUE is a URL-encoded query parameter value. Content
 * type IDs become a URL path segment and field NAMES become bracketed
 * parameter names (`filters[author][name][$eq]`, `sort[0]=title:asc`), so both
 * are checked against strict patterns first: a content type can never leave
 * `/api/<type>` (`../`, `?`, `%2F`), and a field name can never add an
 * operator (`$ne`, `$or`, `$containsi`), a nesting level (`[`) or a top-level
 * parameter (`&populate=`).
 *
 * @module
 */

import type { CmsQueryOptions } from '@molecule/api-cms'

/** Page size used when `limit` is omitted. */
export const STRAPI_DEFAULT_LIMIT = 100

/** The largest page the bond asks for (Strapi itself caps pages at `api.rest.maxLimit`). */
export const STRAPI_MAX_LIMIT = 1000

/** Populate one level of relations, media, components and dynamic zones, so media can be resolved. */
export const STRAPI_POPULATE = '*'

/** Ordering for slug reads and lists without `orderBy`: newest change first, then ID. */
export const STRAPI_DEFAULT_SORT: readonly string[] = ['updatedAt:desc', 'id:asc']

/** The tie-breaker appended to every sort, so pages never overlap. */
const TIE_BREAKER = 'id:asc'

/** A Strapi API ID: kebab-case, as Strapi itself requires for singular and plural names. */
const CONTENT_TYPE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** The longest content type API ID accepted. */
const CONTENT_TYPE_MAX_LENGTH = 100

/** One attribute name: letters, digits and `_`, not starting with a digit. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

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
 * Checks that a value is a Strapi content type API ID — the plural API ID of a
 * collection type (`articles`, `blog-posts`) or the singular API ID of a
 * single type (`homepage`) — so it is safe as one URL path segment.
 * @param value - The content type.
 * @param label - What the value is, for the error message.
 * @returns The content type.
 * @throws {TypeError} When the value is anything else.
 */
export const assertContentType = (value: unknown, label = 'contentType'): string => {
  if (
    typeof value !== 'string' ||
    value.length > CONTENT_TYPE_MAX_LENGTH ||
    !CONTENT_TYPE.test(value)
  ) {
    throw new TypeError(
      `${label} must be a Strapi API ID in kebab-case — the plural API ID of a collection ` +
        `type (e.g. articles, blog-posts) or a single type's API ID (e.g. homepage) — got ${show(value)}.`,
    )
  }
  return value
}

/**
 * Checks that a value is an attribute path: identifiers (letters, digits,
 * `_`, not starting with a digit) joined by `.`. Names that `Object.prototype`
 * already has (`constructor`, `__proto__`, `toString`, …) are refused too:
 * Strapi's query-string parser drops them, which would silently remove the
 * filter instead of applying it.
 * @param path - The attribute path.
 * @param label - What the path is, for the error message.
 * @returns The path's segments.
 * @throws {TypeError} When the path is anything else.
 */
export const assertFieldPath = (path: unknown, label: string): string[] => {
  const segments = typeof path === 'string' ? path.split('.') : []
  const valid =
    segments.length > 0 &&
    segments.every(
      (segment) => IDENTIFIER.test(segment) && !Object.hasOwn(Object.prototype, segment),
    )
  if (!valid) {
    throw new TypeError(
      `${label} must be an attribute name (letters, digits and _, dotted paths into relations ` +
        `and components allowed), got ${show(path)}.`,
    )
  }
  return segments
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
  const pageSize = limit ?? STRAPI_DEFAULT_LIMIT
  const start = offset ?? 0
  if (!Number.isSafeInteger(pageSize) || pageSize < 0 || pageSize > STRAPI_MAX_LIMIT) {
    throw new RangeError(
      `limit must be a whole number from 0 to ${STRAPI_MAX_LIMIT}, got ${show(limit)}.`,
    )
  }
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + pageSize)) {
    throw new RangeError(`offset must be a whole number of 0 or more, got ${show(offset)}.`)
  }
  return { limit: pageSize, offset: start }
}

/**
 * Builds the sort expressions (`field:direction`).
 * @param orderBy - The requested sort, if any.
 * @returns The expressions; ties always break on `id` so pages are stable.
 * @throws {TypeError} When the field or direction is invalid.
 */
export const sortExpressions = (orderBy: CmsQueryOptions['orderBy']): readonly string[] => {
  if (orderBy === undefined) return STRAPI_DEFAULT_SORT
  if (typeof orderBy !== 'object' || orderBy === null) {
    throw new TypeError(`orderBy must be { field, direction }, got ${show(orderBy)}.`)
  }
  const field = assertFieldPath(orderBy.field, 'orderBy.field').join('.')
  if (orderBy.direction !== 'asc' && orderBy.direction !== 'desc') {
    throw new TypeError(
      `orderBy.direction must be 'asc' or 'desc', got ${show(orderBy.direction)}.`,
    )
  }
  const expression = `${field}:${orderBy.direction}`
  return field === 'id' ? [expression] : [expression, TIE_BREAKER]
}

/**
 * Adds sort expressions as `sort[<n>]=<field>:<direction>` parameters.
 * @param query - The parameters to add to.
 * @param expressions - The validated sort expressions.
 */
export const appendSort = (query: URLSearchParams, expressions: readonly string[]): void => {
  expressions.forEach((expression, index) => query.append(`sort[${index}]`, expression))
}

/**
 * Builds the equality filter parameter name for an attribute path.
 * @param segments - The validated path segments.
 * @returns E.g. `filters[author][name][$eq]`.
 */
export const filterParam = (segments: readonly string[]): string =>
  `filters[${segments.join('][')}][$eq]`

/**
 * Adds equality filters as `filters[<path>][$eq]=<value>` parameters.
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
    const param = filterParam(assertFieldPath(key, 'filters key'))
    const valid =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    if (!valid) {
      throw new TypeError(
        `filters.${key} must be a string, a finite number or a boolean, got ${show(value)}.`,
      )
    }
    query.append(param, String(value))
  }
}

/**
 * Adds offset paging as `pagination[start|limit|withCount]` parameters.
 * @param query - The parameters to add to.
 * @param start - How many entries to skip.
 * @param limit - The page size (at least 1: Strapi turns 0 into 1).
 * @param withCount - Whether Strapi should count every match for `total`.
 */
export const appendPagination = (
  query: URLSearchParams,
  start: number,
  limit: number,
  withCount: boolean,
): void => {
  query.set('pagination[start]', String(start))
  query.set('pagination[limit]', String(limit))
  query.set('pagination[withCount]', String(withCount))
}
