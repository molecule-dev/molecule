/**
 * QuickBooks query-language helpers. QuickBooks reads records with a
 * SQL-like `select … from <Entity> where …` sent as the `query` parameter of
 * `GET /query`; every value the bond puts in one goes through
 * `quoteQueryLiteral()` (strings) or `isQuickBooksId()` (ids), never raw.
 *
 * @see https://developer.intuit.com/app/developer/qbo/docs/learn/explore-the-quickbooks-online-api/data-queries
 *
 * @module
 */

import { hasControlCharacter } from './values.js'

/** The entities this bond queries. A fixed list, so no caller text names an entity. */
export type QuickBooksQueryEntity = 'Customer' | 'Vendor' | 'Invoice' | 'Bill' | 'Account' | 'Item'

/** The most rows one QuickBooks query returns (`MAXRESULTS` cap). */
export const QUICKBOOKS_MAX_RESULTS = 1000

/** The longest string literal the bond sends (QuickBooks names are at most 500 characters). */
const MAX_LITERAL_LENGTH = 500

/**
 * Quotes a string as a QuickBooks query literal: wrapped in single quotes,
 * with every backslash and single quote escaped by a backslash
 * (`Bob's \ Co` → `'Bob\'s \\ Co'`), so the value can never end the literal
 * and add a clause of its own.
 *
 * @param value - The string to quote.
 * @returns The quoted literal.
 * @throws {TypeError} When the value is not a string, holds a control
 *   character (a newline, a tab, NUL, …) or is longer than 500 characters.
 */
export const quoteQueryLiteral = (value: string): string => {
  if (typeof value !== 'string') {
    throw new TypeError('A QuickBooks query value must be a string')
  }
  if (hasControlCharacter(value)) {
    throw new TypeError(
      'A QuickBooks query value cannot contain control characters (newlines, tabs, NUL, …)',
    )
  }
  if (value.length > MAX_LITERAL_LENGTH) {
    throw new TypeError(`A QuickBooks query value is at most ${MAX_LITERAL_LENGTH} characters`)
  }
  return `'${value.replace(/[\\']/g, (char) => `\\${char}`)}'`
}

/** One `select` statement, built from fixed parts and already-quoted values. */
export interface QuickBooksSelect {
  /** The entity to read. */
  entity: QuickBooksQueryEntity
  /**
   * Conditions joined with `AND`. Each is built by the bond from a fixed
   * field name, a fixed operator and a quoted literal — never caller text.
   */
  where?: readonly string[]
  /** `true` for `select count(*)` (answer in `QueryResponse.totalCount`). */
  count?: boolean
  /** 1-based first row (`STARTPOSITION`). */
  startPosition?: number
  /** Rows to return (`MAXRESULTS`), at most 1000. */
  maxResults?: number
}

/**
 * Writes a `select` statement.
 * @param select - The entity, conditions and paging.
 * @returns The statement, e.g. `select * from Invoice where Balance > '0' STARTPOSITION 1 MAXRESULTS 100`.
 * @throws {RangeError} When the paging numbers are out of range.
 */
export const selectStatement = (select: QuickBooksSelect): string => {
  const parts = [`select ${select.count ? 'count(*)' : '*'} from ${select.entity}`]
  if (select.where && select.where.length > 0) parts.push(`where ${select.where.join(' AND ')}`)
  if (select.startPosition !== undefined) {
    if (!Number.isSafeInteger(select.startPosition) || select.startPosition < 1) {
      throw new RangeError('STARTPOSITION must be a positive integer')
    }
    parts.push(`STARTPOSITION ${select.startPosition}`)
  }
  if (select.maxResults !== undefined) {
    if (
      !Number.isSafeInteger(select.maxResults) ||
      select.maxResults < 1 ||
      select.maxResults > QUICKBOOKS_MAX_RESULTS
    ) {
      throw new RangeError(`MAXRESULTS must be an integer from 1 to ${QUICKBOOKS_MAX_RESULTS}`)
    }
    parts.push(`MAXRESULTS ${select.maxResults}`)
  }
  return parts.join(' ')
}
