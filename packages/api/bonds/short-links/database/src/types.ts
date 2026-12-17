/**
 * Configuration for the database-backed short-links provider.
 *
 * @module
 */

/**
 * Options for `createProvider()`. Every field is optional.
 */
export interface DatabaseShortLinksConfig {
  /**
   * Table holding the links (letters, digits and `_`; it is written into SQL).
   *
   * @defaultValue 'short_links'
   */
  tableName?: string

  /**
   * Table holding one row per counted click (letters, digits and `_`).
   *
   * @defaultValue 'short_link_clicks'
   */
  clicksTableName?: string

  /**
   * Record a click row (referrer, user agent, country) on every counted
   * resolve. With `false` only the `clicks` counter is kept and the clicks
   * table is never read or written.
   *
   * @defaultValue true
   */
  recordClicks?: boolean

  /**
   * Length of generated codes, 6 to 64. Seven base62 characters give 62^7
   * (about 3.5 trillion) codes, so codes cannot be enumerated by guessing.
   *
   * @defaultValue 7
   */
  codeLength?: number

  /**
   * How many generated codes to try before giving up when a code is taken, 1 to 20.
   *
   * @defaultValue 5
   */
  maxAttempts?: number

  /**
   * Extra reserved words refused as custom codes (case-insensitive), on top
   * of `RESERVED_SHORT_LINK_CODES` from `@molecule/api-short-links` — add the
   * first path segment of every route your app serves beside its short links.
   */
  reservedCodes?: readonly string[]
}
