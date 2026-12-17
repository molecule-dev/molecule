/**
 * Types for the Sanity CMS bond.
 *
 * @module
 */

/**
 * Options for `createProvider()`.
 */
export interface SanityProviderOptions {
  /**
   * Field path holding a document's slug string. Defaults to `slug.current`
   * (Sanity's `slug` field type). Letters, digits, `_` and `.` only.
   */
  slugField?: string
  /**
   * Field holding a document's locale, matched against the `locale` option.
   * Defaults to `language` (the document-internationalization plugin's
   * field). Letters, digits, `_` and `.` only.
   */
  localeField?: string
}

/** A value bound to a GROQ `$parameter` — always sent as JSON data, never as query text. */
export type SanityParamValue = string | number | boolean | string[]

/** A parameterized GROQ query ready to send. */
export interface GroqQuery {
  /** The GROQ query text; every caller-supplied value is a `$parameter`. */
  query: string
  /** The values for the query's `$parameters`, keyed without the `$`. */
  params: Record<string, SanityParamValue>
}

/** How one query is sent. */
export interface SanityQueryContext {
  /** Read drafts (live API host, drafts perspective, token required). */
  preview: boolean
  /** The `CmsProvider` operation, reported with any failure. */
  operation: string
}

/** The Sanity configuration resolved from the environment for one request. */
export interface SanityRequestConfig {
  /** The query endpoint URL, without a query string. */
  endpoint: string
  /** The perspective sent with the query. */
  perspective: 'published' | 'drafts' | 'previewDrafts'
  /** The API token, when one is configured. */
  token?: string
}
