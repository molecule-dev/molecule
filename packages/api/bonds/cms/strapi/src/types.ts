/**
 * Types for the Strapi CMS bond.
 *
 * @module
 */

/**
 * The Strapi major version the server runs. It decides the entry ID filter
 * (`documentId` on 5, `id` on 4), the draft parameter (`status=draft` on 5,
 * `publicationState=preview` on 4) and the response format the bond expects.
 */
export type StrapiVersion = 4 | 5

/**
 * Options for `createProvider()`.
 */
export interface StrapiProviderOptions {
  /**
   * The Strapi major version the server runs. Defaults to `5`. A response in
   * the other version's format throws a `StrapiApiError` naming this option.
   */
  version?: StrapiVersion
  /**
   * Attribute holding an entry's slug, used by `getEntryBySlug()` and mapped
   * to `CmsEntry.slug`. Defaults to `slug`. Letters, digits and `_` only.
   */
  slugField?: string
}

/** How one request is sent. */
export interface StrapiRequestContext {
  /** Read drafts (needs `STRAPI_API_TOKEN`). */
  preview: boolean
  /** The `CmsProvider` operation, reported with any failure. */
  operation: string
}

/** The Strapi configuration resolved from the environment for one request. */
export interface StrapiRequestConfig {
  /** The public server URL (`STRAPI_URL`), without a trailing slash; media URLs resolve against it. */
  serverUrl: string
  /** The REST API base (`STRAPI_BASE_URL`, else `<STRAPI_URL>/api`), without a trailing slash. */
  apiUrl: string
  /** The API token, when one is configured. */
  token?: string
}

/** A Strapi Content API response, narrowed to what the bond reads. */
export interface StrapiContentResponse {
  /** A list (collection type), one entry or `null` (single type). */
  data: unknown
  /** `meta.pagination` and friends; `{}` when the body had none. */
  meta: Record<string, unknown>
  /** The public server URL the response's relative media URLs resolve against. */
  serverUrl: string
}

/** A Strapi upload files response, narrowed to what the bond reads. */
export interface StrapiFilesResponse {
  /** The media files that matched. */
  files: unknown[]
  /** The public server URL the files' relative URLs resolve against. */
  serverUrl: string
}
