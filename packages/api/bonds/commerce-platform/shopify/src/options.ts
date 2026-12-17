/**
 * List options → GraphQL variables.
 *
 * @module
 */

import type { CommerceListOptions } from '@molecule/api-commerce-platform'

import { isRecord } from './errors.js'

/** The paging variables of one list query. */
export interface ListVariables {
  /** Page size, clamped to 1–`max`. */
  first: number
  /** The previous page's cursor, or `undefined` for the first page. */
  after: string | undefined
  /** The search query, or `undefined` for none. */
  query: string | undefined
}

/**
 * Reads an optional string option; `null` and `''` read as absent.
 * @param operation - The provider operation, for the error.
 * @param name - The option name, for the error.
 * @param value - The value.
 * @returns The string, or `undefined`.
 * @throws {TypeError} When the value is neither absent nor a string.
 */
const optionalStringOption = (
  operation: string,
  name: string,
  value: unknown,
): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new TypeError(
      `${operation} ${name} must be a string — pass one query parameter value, not an array or object`,
    )
  }
  return value
}

/**
 * Converts list options into the query's paging variables. `limit` is
 * clamped to 1–`max` (a non-numeric limit uses `max`, a numeric string is
 * read as its number); `cursor` and `query` are passed through unchanged as
 * GraphQL variables.
 * @param operation - The provider operation, for errors.
 * @param options - The caller's options.
 * @param max - The largest page this query allows (also the default).
 * @returns The variables.
 * @throws {TypeError} When `options` is not an object, or `cursor` / `query` is not a string.
 */
export const listVariables = (
  operation: string,
  options: CommerceListOptions | undefined,
  max: number,
): ListVariables => {
  if (options !== undefined && options !== null && !isRecord(options)) {
    throw new TypeError(`${operation} options must be an object such as { limit, cursor, query }`)
  }
  const limit = options?.limit === undefined || options.limit === null ? max : Number(options.limit)
  return {
    first: Number.isFinite(limit) ? Math.min(max, Math.max(1, Math.floor(limit))) : max,
    after: optionalStringOption(operation, 'cursor', options?.cursor),
    query: optionalStringOption(operation, 'query', options?.query),
  }
}
