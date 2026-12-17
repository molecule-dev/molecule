/**
 * Safe Shopify search-syntax values.
 *
 * @see https://shopify.dev/docs/api/usage/search-syntax
 *
 * @module
 */

/**
 * Quotes a value for Shopify search syntax so it is matched as ONE phrase
 * and can never add terms, connectives or field filters of its own.
 *
 * Wraps the value in double quotes and backslash-escapes every `\` and `"`
 * inside it. Use it for every piece of user input placed in a `query`:
 * without it, a search box value such as `shirt OR status:draft` widens
 * `status:active title:${value}` to draft products.
 *
 * @example
 * ```typescript
 * const searchText = 'shirt OR status:draft' // what the user typed
 * await listProducts({ query: `status:active title:${quoteSearchValue(searchText)}` })
 * // sends: status:active title:"shirt OR status:draft" — one literal phrase
 * ```
 *
 * @param value - The raw user input.
 * @returns The quoted, escaped value, including its surrounding quotes.
 * @throws {TypeError} When `value` is not a string (e.g. a repeated query parameter, an array).
 */
export const quoteSearchValue = (value: string): string => {
  if (typeof value !== 'string') {
    throw new TypeError(
      'quoteSearchValue expects a string — read a single query parameter value, not an array',
    )
  }
  return `"${value.replace(/[\\"]/g, (character) => `\\${character}`)}"`
}
