/**
 * CQL (Confluence Query Language) building for title search. User text only
 * ever reaches CQL inside a quoted string, escaped, as an exact-phrase match
 * per word — it can never add a clause, an operator, a wildcard or a fuzzy
 * match.
 *
 * @see https://developer.atlassian.com/cloud/confluence/advanced-searching-using-cql/
 *
 * @module
 */

/** The most characters `search()` accepts in a query. */
export const CONFLUENCE_MAX_QUERY_LENGTH = 500

/** The most words `search()` matches; each becomes one CQL clause. */
export const CONFLUENCE_MAX_QUERY_WORDS = 32

/**
 * Quotes a value as a CQL string literal: `"` and `\` are escaped with a
 * backslash, so the value cannot end the string. Control characters, which
 * cannot be part of a CQL string, become spaces.
 *
 * @param value - Any text.
 * @returns The CQL string literal, quotes included.
 */
export const cqlString = (value: string): string =>
  `"${value.replace(/\p{Cc}/gu, ' ').replace(/[\\"]/g, '\\$&')}"`

/**
 * Splits a search query into the words to match. Quotes, backslashes and
 * control characters separate words (they are never part of one), and a
 * "word" with no letter or digit (`-`, `&`) is dropped: Confluence's index
 * holds no such term, so it could never match.
 *
 * @param query - The query as given.
 * @returns The words, in order.
 * @throws {TypeError} When the query is longer than {@link CONFLUENCE_MAX_QUERY_LENGTH}
 *   characters or has more than {@link CONFLUENCE_MAX_QUERY_WORDS} words.
 */
export const queryWords = (query: string): string[] => {
  if (query.length > CONFLUENCE_MAX_QUERY_LENGTH) {
    throw new TypeError(
      `query is ${query.length} characters; search() takes at most ` +
        `${CONFLUENCE_MAX_QUERY_LENGTH}. Trim it before searching.`,
    )
  }
  const words = query
    .replace(/[\\"\p{Cc}]/gu, ' ')
    .split(/\s+/u)
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
  if (words.length > CONFLUENCE_MAX_QUERY_WORDS) {
    throw new TypeError(
      `query has ${words.length} words; search() matches at most ` +
        `${CONFLUENCE_MAX_QUERY_WORDS}. Trim it before searching.`,
    )
  }
  return words
}

/** What a search covers. */
export interface TitleSearch {
  /** The words every result's title must contain (none lists everything). */
  words: readonly string[]
  /** Only pages, or only databases; both when absent. */
  filter?: 'page' | 'database'
  /** The key of the one space to search, when the bond is confined to one. */
  spaceKey?: string
}

/**
 * Builds the CQL for a title search. Each word becomes
 * `title ~ "\"word\""` — an exact-phrase text match, in which Confluence
 * treats `*`, `?`, `~`, `AND`, `OR` and every other operator as plain text —
 * and all must match, in any order. With no words, everything is listed,
 * most recently modified first.
 *
 * @param search - The words, type filter and space.
 * @returns The CQL query.
 */
export const titleSearchCql = (search: TitleSearch): string => {
  const clauses = [
    search.filter ? `type = ${search.filter}` : 'type in (page, database)',
    ...(search.spaceKey !== undefined ? [`space = ${cqlString(search.spaceKey)}`] : []),
    ...search.words.map((word) => `title ~ ${cqlString(`"${word}"`)}`),
  ]
  return `${clauses.join(' AND ')}${search.words.length === 0 ? ' order by lastmodified desc' : ''}`
}
