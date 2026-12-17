/**
 * Types for the Contentful CMS bond.
 *
 * @module
 */

/**
 * Options for `createProvider()`.
 */
export interface ContentfulProviderOptions {
  /**
   * Field ID holding an entry's slug, used by `getEntryBySlug()` and mapped
   * to `CmsEntry.slug`. Defaults to `slug`. Letters, digits and `_` only.
   */
  slugField?: string
}

/** How one request is sent. */
export interface ContentfulRequestContext {
  /** Read drafts (Content Preview API, preview token). */
  preview: boolean
  /** The `CmsProvider` operation, reported with any failure. */
  operation: string
}

/** The Contentful configuration resolved from the environment for one request. */
export interface ContentfulRequestConfig {
  /** `<base>/spaces/<space>/environments/<env>`, without a trailing slash. */
  environmentUrl: string
  /** The access token for this request (delivery or preview). */
  token: string
}

/** A Contentful collection response, narrowed to what the bond reads. */
export interface ContentfulCollection {
  /** The entries or assets on this page. */
  items: unknown[]
  /** How many items match across all pages. */
  total: number
  /** Linked resources returned beside the items. */
  includes?: { Asset?: unknown[]; Entry?: unknown[] }
}
