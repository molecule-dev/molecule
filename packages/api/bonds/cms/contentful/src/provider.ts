/**
 * Contentful provider implementation of the `CmsProvider` interface.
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

import { ContentfulApiError, contentfulCollection, contentfulFailure, isRecord } from './client.js'
import {
  appendFilters,
  assertNonEmptyString,
  CONTENTFUL_DEFAULT_ORDER,
  CONTENTFUL_INCLUDE_DEPTH,
  orderParam,
  resolvePaging,
} from './query.js'
import type {
  ContentfulCollection,
  ContentfulProviderOptions,
  ContentfulRequestContext,
} from './types.js'

/** The slug field ID used when `slugField` is not given. */
export const CONTENTFUL_DEFAULT_SLUG_FIELD = 'slug'

/** A Contentful field ID: letters, digits and `_`, not starting with a digit. */
const FIELD_ID = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A link to an asset: `{ sys: { type: 'Link', linkType: 'Asset', id } }`. */
interface AssetLink {
  sys: { type: 'Link'; linkType: 'Asset'; id: string }
}

/**
 * Whether a value is a link to an asset.
 * @param value - Any value inside an entry's fields.
 * @returns `true` for an asset link.
 */
const isAssetLink = (value: unknown): value is AssetLink =>
  isRecord(value) &&
  isRecord(value.sys) &&
  value.sys.type === 'Link' &&
  value.sys.linkType === 'Asset' &&
  typeof value.sys.id === 'string'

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
 * Reads a field value that may be localized: a read with `locale: '*'`
 * returns `{ 'en-US': value, … }` instead of the value itself.
 * @param value - The field value or locale map.
 * @param accept - Whether a candidate is the value being looked for.
 * @returns The value itself when accepted, else the first accepted locale's value.
 */
const localized = <V>(
  value: unknown,
  accept: (candidate: unknown) => candidate is V,
): V | undefined => {
  if (accept(value)) return value
  if (isRecord(value)) return Object.values(value).find(accept)
  return undefined
}

/**
 * Whether a value is a non-empty string (type guard for `localized`).
 * @param candidate - Any value.
 * @returns `true` for a non-empty string.
 */
const isNonEmptyString = (candidate: unknown): candidate is string =>
  typeof candidate === 'string' && candidate !== ''

/**
 * Whether a value is an asset `file` object with a URL.
 * @param candidate - Any value.
 * @returns `true` for `{ url: string, … }`.
 */
const isAssetFile = (candidate: unknown): candidate is Record<string, unknown> & { url: string } =>
  isRecord(candidate) && typeof candidate.url === 'string' && candidate.url !== ''

/**
 * Maps a Contentful asset to a `CmsAsset`.
 * @param raw - An asset from `items` or `includes.Asset`.
 * @returns The asset, or `null` when it has no ID or no file URL.
 */
const toAsset = (raw: unknown): CmsAsset | null => {
  if (!isRecord(raw) || !isRecord(raw.sys) || !isRecord(raw.fields)) return null
  const id = nonEmptyString(raw.sys.id)
  const file = localized(raw.fields.file, isAssetFile)
  if (!id || !file) return null
  // Contentful serves protocol-relative URLs (//images.ctfassets.net/…).
  const url = file.url.startsWith('//') ? `https:${file.url}` : file.url
  const title = localized(raw.fields.title, isNonEmptyString) ?? nonEmptyString(file.fileName)
  const mimeType = nonEmptyString(file.contentType)
  const details = isRecord(file.details) ? file.details : {}
  const image = isRecord(details.image) ? details.image : {}
  const width = finiteNumber(image.width)
  const height = finiteNumber(image.height)
  const sizeBytes = finiteNumber(details.size)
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
 * Indexes a collection's included assets by ID.
 * @param collection - The collection response.
 * @returns The mappable included assets by ID.
 */
const includedAssets = (collection: ContentfulCollection): Map<string, CmsAsset> => {
  const assets = new Map<string, CmsAsset>()
  for (const raw of collection.includes?.Asset ?? []) {
    const asset = toAsset(raw)
    if (asset) assets.set(asset.id, asset)
  }
  return assets
}

/**
 * Replaces every resolvable asset link inside a value with its asset —
 * including links nested in rich text (`data.target`) and arrays.
 * @param value - An entry's field value (or any part of it).
 * @param assets - The included assets by ID.
 * @returns A copy with links replaced; links without an included asset are kept.
 */
const replaceAssetLinks = (value: unknown, assets: ReadonlyMap<string, CmsAsset>): unknown => {
  if (Array.isArray(value)) return value.map((item) => replaceAssetLinks(item, assets))
  if (isAssetLink(value)) return assets.get(value.sys.id) ?? value
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceAssetLinks(item, assets)]),
    )
  }
  return value
}

/**
 * Creates a Contentful CMS provider.
 *
 * @param options - Which field holds an entry's slug.
 * @returns A provider implementing `CmsProvider`.
 * @throws {TypeError} When `slugField` is not a Contentful field ID.
 */
export const createProvider = (options: ContentfulProviderOptions = {}): CmsProvider => {
  const slugField = options.slugField ?? CONTENTFUL_DEFAULT_SLUG_FIELD
  if (typeof slugField !== 'string' || !FIELD_ID.test(slugField)) {
    throw new TypeError(
      `slugField must be a Contentful field ID (letters, digits and _), got ${JSON.stringify(slugField)}.`,
    )
  }

  /**
   * Maps a Contentful entry to a `CmsEntry`, resolving included asset links.
   * @param raw - An entry from `items`.
   * @param assets - The collection's included assets by ID.
   * @param context - The request context (preview reads have no publish time).
   * @returns The entry.
   * @throws {ContentfulApiError} When the item is not an entry.
   */
  const toEntry = (
    raw: unknown,
    assets: ReadonlyMap<string, CmsAsset>,
    context: ContentfulRequestContext,
  ): CmsEntry => {
    const sys = isRecord(raw) && isRecord(raw.sys) ? raw.sys : undefined
    const id = nonEmptyString(sys?.id)
    const typeLink = isRecord(sys?.contentType) ? sys.contentType.sys : undefined
    const contentType = isRecord(typeLink) ? nonEmptyString(typeLink.id) : undefined
    if (!isRecord(raw) || !sys || !id || !contentType) {
      throw contentfulFailure(
        context.operation,
        'ContentfulInvalidResponse',
        new ContentfulApiError('Contentful returned an item that is not an entry', { body: raw }),
      )
    }
    const rawFields = isRecord(raw.fields) ? raw.fields : {}
    const fields = Object.fromEntries(
      Object.entries(rawFields).map(([key, value]) => [key, replaceAssetLinks(value, assets)]),
    )
    const slug = nonEmptyString(rawFields[slugField])
    const locale = nonEmptyString(sys.locale)
    const createdAt = nonEmptyString(sys.createdAt)
    const updatedAt = nonEmptyString(sys.updatedAt)
    // Every Delivery API entry is published; its updatedAt is when that version was published.
    // A Preview API entry may be an unpublished draft, so it has no known publish time.
    const publishedAt = context.preview ? undefined : updatedAt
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
   * Reads the first entry of a one-item entries query.
   * @param query - The collection parameters.
   * @param context - The request context.
   * @returns The entry, or `null` when the collection is empty.
   */
  const readOne = async <T>(
    query: URLSearchParams,
    context: ContentfulRequestContext,
  ): Promise<CmsEntry<T> | null> => {
    const collection = await contentfulCollection('/entries', query, context)
    if (collection.items.length === 0) return null
    return toEntry(collection.items[0], includedAssets(collection), context) as CmsEntry<T>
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
      // An empty sys.id filter would match every entry; nothing has an empty ID.
      if (id.trim() === '') return null
      const preview = options.preview === true
      const query = new URLSearchParams({
        'sys.id': id,
        limit: '1',
        include: String(CONTENTFUL_INCLUDE_DEPTH),
      })
      if (contentType) query.set('content_type', contentType)
      if (locale) query.set('locale', locale)
      return readOne<T>(query, { preview, operation: 'getEntry' })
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
      const query = new URLSearchParams({
        content_type: contentType,
        [`fields.${slugField}`]: slug,
        limit: '1',
        include: String(CONTENTFUL_INCLUDE_DEPTH),
        order: CONTENTFUL_DEFAULT_ORDER,
      })
      if (locale) query.set('locale', locale)
      return readOne<T>(query, { preview, operation: 'getEntryBySlug' })
    },

    async listEntries<T = Record<string, unknown>>(
      options: CmsQueryOptions,
    ): Promise<CmsListResult<T>> {
      if (!isRecord(options)) throw new TypeError('listEntries options must be an object.')
      const contentType = assertNonEmptyString(options.contentType, 'contentType')
      const locale =
        options.locale === undefined ? undefined : assertNonEmptyString(options.locale, 'locale')
      const paging = resolvePaging(options.limit, options.offset)
      const order = orderParam(options.orderBy)
      const preview = options.preview === true

      const query = new URLSearchParams({ content_type: contentType })
      if (locale) query.set('locale', locale)
      appendFilters(query, options.filters)
      query.set('order', order)
      query.set('limit', String(paging.limit))
      query.set('skip', String(paging.offset))
      query.set('include', String(CONTENTFUL_INCLUDE_DEPTH))

      const context: ContentfulRequestContext = { preview, operation: 'listEntries' }
      const collection = await contentfulCollection('/entries', query, context)
      const assets = includedAssets(collection)
      return {
        items: collection.items.map((raw) => toEntry(raw, assets, context)) as CmsEntry<T>[],
        total: collection.total,
        limit: paging.limit,
        offset: paging.offset,
      }
    },

    async getAsset(id: string): Promise<CmsAsset | null> {
      if (typeof id !== 'string') throw new TypeError('id must be a string.')
      if (id.trim() === '') return null
      const collection = await contentfulCollection(
        '/assets',
        new URLSearchParams({ 'sys.id': id, limit: '1' }),
        { preview: false, operation: 'getAsset' },
      )
      return collection.items.length === 0 ? null : toAsset(collection.items[0])
    },
  }
}

/**
 * The Contentful CMS provider with the default slug field (`slug`). Reads its
 * configuration from the environment on every call.
 */
export const provider: CmsProvider = createProvider()
