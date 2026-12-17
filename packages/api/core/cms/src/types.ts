/**
 * Type definitions for the headless CMS core interface.
 *
 * @module
 */

/**
 * One content entry (a document) read from a headless CMS, in the same shape
 * whichever provider is bonded.
 *
 * `fields` holds the entry's own content fields. Its type `T` is NOT checked
 * at runtime: the CMS schema decides what arrives, so validate the fields
 * your page depends on before rendering them.
 */
export interface CmsEntry<T = Record<string, unknown>> {
  /** The provider's stable ID for the entry (a draft keeps its published ID). */
  id: string
  /** The content type (Sanity `_type`, Contentful content type ID). */
  contentType: string
  /** The entry's URL slug, when the content type has one. */
  slug?: string
  /** The locale the entry or its fields were read in, when the provider reports one. */
  locale?: string
  /** The entry's content fields. */
  fields: T
  /** When the entry was created (ISO 8601), when the provider reports it. */
  createdAt?: string
  /** When the entry was last changed (ISO 8601), when the provider reports it. */
  updatedAt?: string
  /** When the entry was last published (ISO 8601), when the provider knows it. */
  publishedAt?: string
}

/**
 * Options for listing entries of one content type.
 */
export interface CmsQueryOptions {
  /** The content type to list (required — a list never spans every type). */
  contentType: string
  /** The locale to read entries in. */
  locale?: string
  /**
   * Read unpublished drafts as well as published content. Needs the
   * provider's preview credential; never set it from a public request.
   */
  preview?: boolean
  /**
   * Equality filters: each key is a field name (dotted paths such as
   * `author.name` are allowed) and each value must equal that field.
   * Keys must be plain identifiers; values are always sent as data.
   */
  filters?: Record<string, string | number | boolean>
  /**
   * Sort by one field. Ties are broken by entry ID so paging is stable.
   * Without it, entries come most recently updated first.
   */
  orderBy?: { field: string; direction: 'asc' | 'desc' }
  /** Page size, `0`–`1000`. Bonds use `100` when it is omitted. */
  limit?: number
  /** How many matching entries to skip before the page starts. */
  offset?: number
}

/**
 * One page of entries from `listEntries()`.
 */
export interface CmsListResult<T = Record<string, unknown>> {
  /** The entries on this page. */
  items: CmsEntry<T>[]
  /** How many entries match the query across all pages, when the provider reports it. */
  total?: number
  /** The page size that was applied. */
  limit?: number
  /** The offset that was applied. */
  offset?: number
}

/**
 * A media asset (image, video or file) stored in the CMS.
 */
export interface CmsAsset {
  /** The provider's stable ID for the asset. */
  id: string
  /** An absolute `https://` URL to the asset's file. */
  url: string
  /** The asset's title (or its original file name when it has no title). */
  title?: string
  /** The file's MIME type, e.g. `image/png`. */
  mimeType?: string
  /** Image width in pixels, for images. */
  width?: number
  /** Image height in pixels, for images. */
  height?: number
  /** File size in bytes. */
  sizeBytes?: number
}

/**
 * Options for reading one entry by its ID.
 */
export interface CmsGetEntryOptions {
  /** Answer `null` unless the entry has this content type. */
  contentType?: string
  /** The locale to read the entry in. */
  locale?: string
  /** Read the latest draft instead of the published version. */
  preview?: boolean
}

/**
 * Options for reading one entry by its slug.
 */
export interface CmsGetEntryBySlugOptions {
  /** The locale to read the entry in. */
  locale?: string
  /** Read the latest draft instead of the published version. */
  preview?: boolean
}

/**
 * The interface every headless CMS bond implements.
 *
 * Reads resolve `null` (or an empty page) when nothing matches, and reject
 * only when the CMS could not answer: missing or invalid configuration, an
 * invalid query option, or an unreachable or failing API.
 */
export interface CmsProvider {
  /**
   * Reads one entry by its ID.
   *
   * @param id - The entry's ID.
   * @param options - Optional content type check, locale and preview flag.
   * @returns The entry, or `null` when no entry matches.
   */
  getEntry<T = Record<string, unknown>>(
    id: string,
    options?: CmsGetEntryOptions,
  ): Promise<CmsEntry<T> | null>

  /**
   * Reads one entry of a content type by its slug.
   *
   * @param contentType - The content type to search.
   * @param slug - The entry's slug.
   * @param options - Optional locale and preview flag.
   * @returns The entry, or `null` when no entry matches.
   */
  getEntryBySlug<T = Record<string, unknown>>(
    contentType: string,
    slug: string,
    options?: CmsGetEntryBySlugOptions,
  ): Promise<CmsEntry<T> | null>

  /**
   * Lists one page of entries of a content type.
   *
   * @param options - The content type plus optional locale, preview flag,
   *   equality filters, sort order and paging.
   * @returns The page of entries, with the total match count when known.
   */
  listEntries<T = Record<string, unknown>>(options: CmsQueryOptions): Promise<CmsListResult<T>>

  /**
   * Reads one published asset by its ID. Optional: check for it before calling.
   *
   * @param id - The asset's ID.
   * @returns The asset, or `null` when no asset matches.
   */
  getAsset?(id: string): Promise<CmsAsset | null>
}
