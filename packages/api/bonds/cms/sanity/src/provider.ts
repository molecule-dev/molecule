/**
 * Sanity provider implementation of the `CmsProvider` interface.
 *
 * @module
 */

import type {
  CmsAsset,
  CmsEntry,
  CmsGetEntryBySlugOptions,
  CmsGetEntryOptions,
  CmsListResult,
  CmsProvider,
  CmsQueryOptions,
} from '@molecule/api-cms'

import { isRecord, SanityApiError, sanityFailure, sanityQuery } from './client.js'
import {
  assertFieldPath,
  assertNonEmptyString,
  buildAssetQuery,
  buildEntryFilter,
  buildListQuery,
  buildSingleQuery,
  type EntryFieldPaths,
  orderClause,
  resolvePaging,
  SANITY_ASSET_BATCH_SIZE,
} from './groq.js'
import type { SanityProviderOptions, SanityQueryContext } from './types.js'

/** The slug field path used when `slugField` is not given. */
export const SANITY_DEFAULT_SLUG_FIELD = 'slug.current'

/** The locale field used when `localeField` is not given. */
export const SANITY_DEFAULT_LOCALE_FIELD = 'language'

/** Document keys Sanity manages; everything else is a content field. */
const SYSTEM_KEYS: ReadonlySet<string> = new Set([
  '_id',
  '_type',
  '_rev',
  '_createdAt',
  '_updatedAt',
  '_originalId',
  '_system',
])

/** A Sanity asset document ID (`image-<hash>-<w>x<h>-<ext>`, `file-<hash>-<ext>`). */
const ASSET_ID = /^(?:image|file)-[A-Za-z0-9_-]+$/

/** A reference object pointing at an asset document. */
interface AssetReference {
  _type: 'reference'
  _ref: string
}

/**
 * Whether a value is a reference to an image or file asset document.
 * @param value - Any value inside a document's fields.
 * @returns `true` for `{ _type: 'reference', _ref: 'image-…' | 'file-…' }`.
 */
const isAssetReference = (value: unknown): value is AssetReference =>
  isRecord(value) &&
  value._type === 'reference' &&
  typeof value._ref === 'string' &&
  ASSET_ID.test(value._ref)

/**
 * Reads a (possibly dotted) path from a document.
 * @param doc - The document.
 * @param path - The validated field path.
 * @returns The value, or `undefined` when any step is missing.
 */
const valueAt = (doc: Record<string, unknown>, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), doc)

/**
 * Picks a value when it is a non-empty string.
 * @param value - Any value.
 * @returns The string, or `undefined`.
 */
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Picks a value when it is a finite number.
 * @param value - Any value.
 * @returns The number, or `undefined`.
 */
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * Maps a projected Sanity asset document to a `CmsAsset`.
 * @param doc - One result of the asset projection.
 * @returns The asset, or `null` when the document has no ID or URL.
 */
const toAsset = (doc: unknown): CmsAsset | null => {
  if (!isRecord(doc)) return null
  const id = nonEmptyString(doc._id)
  const url = nonEmptyString(doc.url)
  if (!id || !url) return null
  const title = nonEmptyString(doc.title) ?? nonEmptyString(doc.originalFilename)
  const mimeType = nonEmptyString(doc.mimeType)
  const width = finiteNumber(doc.width)
  const height = finiteNumber(doc.height)
  const sizeBytes = finiteNumber(doc.size)
  return {
    id,
    url,
    ...(title ? { title } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  }
}

/**
 * Collects every asset reference ID inside a value.
 * @param value - A document's fields (or any part of them).
 * @param ids - The set the IDs are added to.
 */
const collectAssetIds = (value: unknown, ids: Set<string>): void => {
  if (Array.isArray(value)) {
    for (const item of value) collectAssetIds(item, ids)
  } else if (isAssetReference(value)) {
    ids.add(value._ref)
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) collectAssetIds(item, ids)
  }
}

/**
 * Replaces every resolvable asset reference inside a value with its asset.
 * @param value - A document's fields (or any part of them).
 * @param assets - The looked-up assets by ID.
 * @returns A copy with references replaced; unresolvable ones are kept.
 */
const replaceAssetReferences = (value: unknown, assets: ReadonlyMap<string, CmsAsset>): unknown => {
  if (Array.isArray(value)) return value.map((item) => replaceAssetReferences(item, assets))
  if (isAssetReference(value)) return assets.get(value._ref) ?? value
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceAssetReferences(item, assets)]),
    )
  }
  return value
}

/**
 * Replaces resolvable asset references in an entry's fields.
 * @param fields - The entry's fields.
 * @param assets - The looked-up assets by ID.
 * @returns A copy of the fields with references replaced.
 */
const replaceInFields = (
  fields: Record<string, unknown>,
  assets: ReadonlyMap<string, CmsAsset>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, replaceAssetReferences(value, assets)]),
  )

/**
 * Looks up asset documents by ID, in batches that keep the GET URL short.
 * @param ids - The asset IDs.
 * @param context - The query context of the read that found them.
 * @returns The assets that exist, by ID.
 */
const fetchAssets = async (
  ids: string[],
  context: SanityQueryContext,
): Promise<Map<string, CmsAsset>> => {
  const assets = new Map<string, CmsAsset>()
  for (let start = 0; start < ids.length; start += SANITY_ASSET_BATCH_SIZE) {
    const result = await sanityQuery(
      buildAssetQuery(ids.slice(start, start + SANITY_ASSET_BATCH_SIZE)),
      context,
    )
    if (!Array.isArray(result)) {
      throw sanityFailure(
        context.operation,
        'SanityInvalidResponse',
        new SanityApiError('Sanity returned a non-array result for an asset lookup', {
          body: result,
        }),
      )
    }
    for (const doc of result) {
      const asset = toAsset(doc)
      if (asset) assets.set(asset.id, asset)
    }
  }
  return assets
}

/**
 * Creates a Sanity CMS provider.
 *
 * @param options - Where documents keep their slug and locale.
 * @returns A provider implementing `CmsProvider`.
 * @throws {TypeError} When `slugField` or `localeField` is not a plain field path.
 */
export const createProvider = (options: SanityProviderOptions = {}): CmsProvider => {
  const paths: EntryFieldPaths = {
    slugField: assertFieldPath(options.slugField ?? SANITY_DEFAULT_SLUG_FIELD, 'slugField'),
    localeField: assertFieldPath(options.localeField ?? SANITY_DEFAULT_LOCALE_FIELD, 'localeField'),
  }

  /**
   * Maps a Sanity document to a `CmsEntry`.
   * @param doc - A document from a query result.
   * @param operation - The operation, for telemetry on a malformed document.
   * @returns The entry.
   * @throws {SanityApiError} When the result is not a document.
   */
  const toEntry = (doc: unknown, operation: string): CmsEntry => {
    const id = isRecord(doc) ? nonEmptyString(doc._id) : undefined
    const contentType = isRecord(doc) ? nonEmptyString(doc._type) : undefined
    if (!isRecord(doc) || !id || !contentType) {
      throw sanityFailure(
        operation,
        'SanityInvalidResponse',
        new SanityApiError('Sanity returned a result that is not a document', { body: doc }),
      )
    }
    const fields = Object.fromEntries(Object.entries(doc).filter(([key]) => !SYSTEM_KEYS.has(key)))
    const slug = nonEmptyString(valueAt(doc, paths.slugField))
    const locale = nonEmptyString(valueAt(doc, paths.localeField))
    const createdAt = nonEmptyString(doc._createdAt)
    const updatedAt = nonEmptyString(doc._updatedAt)
    // Sanity keeps no publish timestamp; the starter schemas' `publishedAt` field is the convention.
    const publishedAt = nonEmptyString(doc.publishedAt)
    return {
      id,
      contentType,
      ...(slug ? { slug } : {}),
      ...(locale ? { locale } : {}),
      fields,
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    }
  }

  /**
   * Replaces asset references in the entries' fields with `CmsAsset`s, using
   * one lookup (batched) for all entries.
   * @param entries - The mapped entries.
   * @param context - The query context of the read.
   * @returns The entries with assets resolved.
   */
  const resolveAssets = async (
    entries: CmsEntry[],
    context: SanityQueryContext,
  ): Promise<CmsEntry[]> => {
    const ids = new Set<string>()
    for (const entry of entries) collectAssetIds(entry.fields, ids)
    if (ids.size === 0) return entries
    const assets = await fetchAssets([...ids], context)
    return entries.map((entry) => ({ ...entry, fields: replaceInFields(entry.fields, assets) }))
  }

  /**
   * Reads the first document matching a filter, mapped and with assets resolved.
   * @param filter - The entry filter.
   * @param context - The query context.
   * @returns The entry, or `null`.
   */
  const readOne = async <T>(
    filter: ReturnType<typeof buildEntryFilter>,
    context: SanityQueryContext,
  ): Promise<CmsEntry<T> | null> => {
    const result = await sanityQuery(buildSingleQuery(filter), context)
    if (result === null || result === undefined) return null
    const [entry] = await resolveAssets([toEntry(result, context.operation)], context)
    return entry as CmsEntry<T>
  }

  return {
    async getEntry<T = Record<string, unknown>>(
      id: string,
      options: CmsGetEntryOptions = {},
    ): Promise<CmsEntry<T> | null> {
      if (typeof id !== 'string') throw new TypeError('id must be a string.')
      const contentType =
        options.contentType === undefined
          ? undefined
          : assertNonEmptyString(options.contentType, 'contentType')
      const locale =
        options.locale === undefined ? undefined : assertNonEmptyString(options.locale, 'locale')
      if (id.trim() === '') return null
      const preview = options.preview === true
      return readOne<T>(buildEntryFilter({ id, contentType, locale, preview }, paths), {
        preview,
        operation: 'getEntry',
      })
    },

    async getEntryBySlug<T = Record<string, unknown>>(
      contentType: string,
      slug: string,
      options: CmsGetEntryBySlugOptions = {},
    ): Promise<CmsEntry<T> | null> {
      assertNonEmptyString(contentType, 'contentType')
      if (typeof slug !== 'string') throw new TypeError('slug must be a string.')
      const locale =
        options.locale === undefined ? undefined : assertNonEmptyString(options.locale, 'locale')
      if (slug.trim() === '') return null
      const preview = options.preview === true
      return readOne<T>(buildEntryFilter({ contentType, slug, locale, preview }, paths), {
        preview,
        operation: 'getEntryBySlug',
      })
    },

    async listEntries<T = Record<string, unknown>>(
      options: CmsQueryOptions,
    ): Promise<CmsListResult<T>> {
      if (!isRecord(options)) throw new TypeError('listEntries options must be an object.')
      const contentType = assertNonEmptyString(options.contentType, 'contentType')
      const locale =
        options.locale === undefined ? undefined : assertNonEmptyString(options.locale, 'locale')
      const paging = resolvePaging(options.limit, options.offset)
      const order = orderClause(options.orderBy)
      const preview = options.preview === true
      const filter = buildEntryFilter(
        { contentType, locale, filters: options.filters, preview },
        paths,
      )
      const context: SanityQueryContext = { preview, operation: 'listEntries' }

      const result = await sanityQuery(buildListQuery(filter, order, paging), context)
      if (!isRecord(result) || !Array.isArray(result.items) || typeof result.total !== 'number') {
        throw sanityFailure(
          context.operation,
          'SanityInvalidResponse',
          new SanityApiError('Sanity returned a list result without items and total', {
            body: result,
          }),
        )
      }
      const entries = await resolveAssets(
        result.items.map((doc) => toEntry(doc, context.operation)),
        context,
      )
      return {
        items: entries as CmsEntry<T>[],
        total: result.total,
        limit: paging.limit,
        offset: paging.offset,
      }
    },

    async getAsset(id: string): Promise<CmsAsset | null> {
      if (typeof id !== 'string') throw new TypeError('id must be a string.')
      if (id.trim() === '') return null
      const assets = await fetchAssets([id], { preview: false, operation: 'getAsset' })
      return assets.get(id) ?? null
    },
  }
}

/**
 * The Sanity CMS provider with default field paths (`slug.current`,
 * `language`). Reads its configuration from the environment on every call.
 */
export const provider: CmsProvider = createProvider()
