/**
 * Types for the Ghost CMS bond.
 *
 * @module
 */

/**
 * A Ghost Content API resource the bond reads — used as `CmsEntry.contentType`
 * and accepted as the `contentType` option.
 */
export type GhostResource = 'posts' | 'pages' | 'tags' | 'authors'

/**
 * Options for `createProvider()`.
 */
export interface GhostProviderOptions {
  /**
   * Filter posts and pages by `locale` using Ghost's multi-language
   * convention: each language has an internal tag `#<locale>` (slug
   * `hash-<locale>`, e.g. `#de` or `#pt-br`). Off by default: Ghost has no
   * per-entry locale, so without it `locale` is checked and otherwise ignored.
   */
  localeTags?: boolean
}

/** How one request is reported. */
export interface GhostRequestContext {
  /** The `CmsProvider` operation, reported with any failure. */
  operation: string
}

/** The Ghost configuration resolved from the environment for one request. */
export interface GhostRequestConfig {
  /** The Content API base URL (`<GHOST_URL>/ghost/api/content`), without a trailing slash. */
  apiUrl: string
  /** The Content API key, sent as the `key` query parameter. */
  key: string
}

/** One page of a Ghost browse response, narrowed to what the bond reads. */
export interface GhostBrowsePage {
  /** The resources on this page. */
  items: unknown[]
  /** How many resources match across all pages (`meta.pagination.total`). */
  total?: number
  /** The page size Ghost applied (`meta.pagination.limit`). */
  limit?: number
}
