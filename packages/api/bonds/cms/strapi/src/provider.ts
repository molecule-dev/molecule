/**
 * Strapi provider implementation of the `CmsProvider` interface.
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

import { isRecord, StrapiApiError, strapiContent, strapiFailure, strapiFiles } from './client.js'
import {
  appendFilters,
  appendPagination,
  appendSort,
  assertContentType,
  assertFieldPath,
  assertNonEmptyString,
  filterParam,
  resolvePaging,
  sortExpressions,
  STRAPI_DEFAULT_SORT,
  STRAPI_POPULATE,
} from './query.js'
import type {
  StrapiContentResponse,
  StrapiProviderOptions,
  StrapiRequestContext,
  StrapiVersion,
} from './types.js'

/** The slug attribute used when `slugField` is not given. */
export const STRAPI_DEFAULT_SLUG_FIELD = 'slug'

/** The Strapi major version used when `version` is not given. */
export const STRAPI_DEFAULT_VERSION: StrapiVersion = 5

/** Attributes Strapi adds to every entry; they map to `CmsEntry` properties, not `fields`. */
const SYSTEM_ATTRIBUTES = new Set([
  'id',
  'documentId',
  'locale',
  'createdAt',
  'updatedAt',
  'publishedAt',
])

/** A positive integer: the only ID a Strapi 4 entry or any upload file can have. */
const NUMERIC_ID = /^[1-9][0-9]{0,9}$/

/** The largest value of Strapi's integer `id` column; a larger one makes the database fail the query. */
const MAX_NUMERIC_ID = 2_147_483_647

/** What `getEntry()` throws without `options.contentType`. */
const CONTENT_TYPE_REQUIRED =
  "getEntry needs options.contentType with Strapi: its REST API reads entries through each content type's endpoint, " +
  "e.g. getEntry(id, { contentType: 'articles' }) with the type's plural API ID."

/** A Strapi 4 entity: `{ id, attributes: { … } }`. */
interface V4Entity {
  id: number | string
  attributes: Record<string, unknown>
}

/**
 * Whether an ID can be a Strapi integer ID.
 * @param id - The requested ID.
 * @returns `true` for a positive integer within the `id` column's range.
 */
const isNumericId = (id: string): boolean => NUMERIC_ID.test(id) && Number(id) <= MAX_NUMERIC_ID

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
 * Whether a value is a Strapi 4 entity (`{ id, attributes }`).
 * @param value - Any value.
 * @returns `true` for a Strapi 4 entity.
 */
const isV4Entity = (value: unknown): value is V4Entity =>
  isRecord(value) &&
  (typeof value.id === 'number' || typeof value.id === 'string') &&
  isRecord(value.attributes)

/**
 * Flattens one Strapi 4 entity to the Strapi 5 shape (`{ id, ...attributes }`).
 * @param entity - The entity.
 * @returns The flat record, its populated relations and media flattened too.
 */
const flattenEntity = (entity: V4Entity): Record<string, unknown> => ({
  id: entity.id,
  ...flattenRecord(entity.attributes),
})

/**
 * Flattens Strapi 4's relation and media wrappers inside a value:
 * `{ data: { id, attributes } }` becomes the flat record, `{ data: [...] }` a
 * flat array and `{ data: null }` `null`, as Strapi 5 returns them.
 * @param value - Any part of a Strapi 4 entry's attributes.
 * @returns The value with every wrapper flattened.
 */
const flattenV4 = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(flattenV4)
  if (!isRecord(value)) return value
  const keys = Object.keys(value)
  if (keys.length === 1 && keys[0] === 'data') {
    const data = value.data
    if (data === null) return null
    if (isV4Entity(data)) return flattenEntity(data)
    if (Array.isArray(data) && data.every(isV4Entity)) return data.map(flattenEntity)
  }
  return flattenRecord(value)
}

/**
 * Flattens every value of a record (see `flattenV4`).
 * @param record - The record.
 * @returns A copy with every value flattened.
 */
const flattenRecord = (record: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, flattenV4(value)]))

/**
 * Whether a value is a populated media file (an upload plugin file record).
 * @param value - Any value inside an entry's attributes.
 * @returns `true` for a media file.
 */
const isMediaFile = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) &&
  typeof value.url === 'string' &&
  typeof value.mime === 'string' &&
  typeof value.hash === 'string' &&
  typeof value.provider === 'string'

/**
 * Makes a media file URL absolute: a relative `/uploads/…` URL (Strapi's own
 * local storage) is resolved against the public server URL, a
 * protocol-relative one gets `https:`.
 * @param url - The file's `url`.
 * @param serverUrl - The public Strapi server URL.
 * @returns The absolute http(s) URL, or `undefined` for anything else (e.g. `javascript:`).
 */
const absoluteMediaUrl = (url: unknown, serverUrl: string): string | undefined => {
  if (typeof url !== 'string' || url === '') return undefined
  const candidate = url.startsWith('//')
    ? `https:${url}`
    : url.startsWith('/')
      ? `${serverUrl}${url}`
      : url
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch (_error) {
    // Intentional: an unparseable URL leaves the file unresolved (the caller keeps it as is).
    return undefined
  }
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined
}

/**
 * Maps a Strapi media file to a `CmsAsset`.
 * @param file - A flat upload file record.
 * @param serverUrl - The public Strapi server URL.
 * @returns The asset, or `null` when it has no ID or no usable URL.
 */
const toAsset = (file: Record<string, unknown>, serverUrl: string): CmsAsset | null => {
  // The upload plugin reads files by their integer `id`, so that is the asset ID.
  const id =
    typeof file.id === 'number' && Number.isSafeInteger(file.id)
      ? String(file.id)
      : nonEmptyString(file.id)
  const url = absoluteMediaUrl(file.url, serverUrl)
  if (!id || !url) return null
  const title = nonEmptyString(file.name)
  const mimeType = nonEmptyString(file.mime)
  const width = finiteNumber(file.width)
  const height = finiteNumber(file.height)
  // Strapi stores the size in kilobytes (bytes / 1000, two decimals).
  const sizeKb = finiteNumber(file.size)
  return {
    id,
    url,
    ...(title ? { title } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(sizeKb !== undefined ? { sizeBytes: Math.round(sizeKb * 1000) } : {}),
  }
}

/**
 * Replaces every populated media file inside a value with a `CmsAsset` —
 * including files in arrays (multiple media), components, dynamic zones and
 * populated relations.
 * @param value - An entry's attribute value (or any part of it).
 * @param serverUrl - The public Strapi server URL.
 * @returns A copy with files replaced; a file without a usable URL is kept as is.
 */
const replaceMedia = (value: unknown, serverUrl: string): unknown => {
  if (Array.isArray(value)) return value.map((item) => replaceMedia(item, serverUrl))
  if (isMediaFile(value)) return toAsset(value, serverUrl) ?? value
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceMedia(item, serverUrl)]),
    )
  }
  return value
}

/**
 * The items of a Content API `data`: a collection type's list, a single
 * type's one entry, or none.
 * @param data - The response's `data`.
 * @returns The raw items.
 */
const itemsOf = (data: unknown): unknown[] =>
  Array.isArray(data) ? data : data === null || data === undefined ? [] : [data]

/**
 * Creates a Strapi CMS provider.
 *
 * @param options - The Strapi major version, and which attribute holds an entry's slug.
 * @returns A provider implementing `CmsProvider`.
 * @throws {TypeError} When `version` is not 4 or 5, or `slugField` is not an attribute name.
 */
export const createProvider = (options: StrapiProviderOptions = {}): CmsProvider => {
  // Only an omitted option takes the default: `null` is a mistake to report, not "unset".
  const version = options.version === undefined ? STRAPI_DEFAULT_VERSION : options.version
  if (version !== 4 && version !== 5) {
    throw new TypeError(
      `version must be 4 or 5 (the Strapi major version), got ${JSON.stringify(version)}.`,
    )
  }
  const slugField = options.slugField === undefined ? STRAPI_DEFAULT_SLUG_FIELD : options.slugField
  if (typeof slugField !== 'string' || slugField.includes('.')) {
    throw new TypeError(
      `slugField must be a Strapi attribute name (letters, digits and _), got ${JSON.stringify(slugField)}.`,
    )
  }
  assertFieldPath(slugField, 'slugField')

  /**
   * Builds the error for an answer in the other Strapi version's format.
   * @param context - The request context.
   * @param raw - The item that showed the format.
   * @returns The reported error.
   */
  const versionMismatch = (context: StrapiRequestContext, raw: unknown): StrapiApiError =>
    strapiFailure(
      context.operation,
      'StrapiVersionMismatch',
      new StrapiApiError(
        version === 5
          ? 'Strapi answered in the Strapi 4 format ({ id, attributes }), but this provider is set ' +
              'up for Strapi 5: bond createProvider({ version: 4 }) from @molecule/api-cms-strapi.'
          : 'Strapi answered in the Strapi 5 format (flat entries with a documentId), but this ' +
              'provider is set up for Strapi 4: bond createProvider() from @molecule/api-cms-strapi ' +
              '(Strapi 5 is the default) or its provider export.',
        { code: 'VersionMismatch', body: raw },
      ),
    )

  /**
   * Maps a Strapi entry to a `CmsEntry`, resolving populated media.
   * @param raw - An item of the response's `data`.
   * @param contentType - The API ID the entry was read from.
   * @param serverUrl - The public Strapi server URL.
   * @param context - The request context.
   * @returns The entry.
   * @throws {StrapiApiError} When the item is not an entry of the configured version.
   */
  const toEntry = (
    raw: unknown,
    contentType: string,
    serverUrl: string,
    context: StrapiRequestContext,
  ): CmsEntry => {
    let id: string | undefined
    let record: Record<string, unknown> | undefined
    if (version === 5) {
      if (isRecord(raw) && nonEmptyString(raw.documentId)) {
        id = nonEmptyString(raw.documentId)
        record = raw
      } else if (isV4Entity(raw)) {
        throw versionMismatch(context, raw)
      }
    } else if (isV4Entity(raw)) {
      id = typeof raw.id === 'number' ? String(raw.id) : nonEmptyString(raw.id)
      record = flattenRecord(raw.attributes)
    } else if (isRecord(raw) && typeof raw.documentId === 'string') {
      throw versionMismatch(context, raw)
    }
    if (!id || !record) {
      throw strapiFailure(
        context.operation,
        'StrapiInvalidResponse',
        new StrapiApiError(`Strapi returned an item that is not a Strapi ${version} entry`, {
          body: raw,
        }),
      )
    }
    const fields = Object.fromEntries(
      Object.entries(record)
        .filter(([key]) => !SYSTEM_ATTRIBUTES.has(key))
        .map(([key, value]) => [key, replaceMedia(value, serverUrl)]),
    )
    const slug = nonEmptyString(record[slugField])
    const locale = nonEmptyString(record.locale)
    const createdAt = nonEmptyString(record.createdAt)
    const updatedAt = nonEmptyString(record.updatedAt)
    // A draft has publishedAt null; a published entry carries its publish time.
    const publishedAt = nonEmptyString(record.publishedAt)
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
   * Adds the locale, the draft flag of the configured version, and populate.
   * @param query - The parameters to add to.
   * @param locale - The locale to read, if any.
   * @param preview - Whether to read drafts.
   */
  const appendReadOptions = (
    query: URLSearchParams,
    locale: string | undefined,
    preview: boolean,
  ): void => {
    if (locale !== undefined) query.set('locale', locale)
    if (preview) {
      if (version === 5) query.set('status', 'draft')
      else query.set('publicationState', 'preview')
    }
    query.set('populate', STRAPI_POPULATE)
  }

  /**
   * Reads a Content API endpoint and maps its items.
   * @param contentType - The validated API ID.
   * @param query - The parameters.
   * @param context - The request context.
   * @returns The response and its mapped entries.
   */
  const readEntries = async (
    contentType: string,
    query: URLSearchParams,
    context: StrapiRequestContext,
  ): Promise<{ response: StrapiContentResponse; entries: CmsEntry[] }> => {
    const response = await strapiContent(contentType, query, context)
    const entries = itemsOf(response.data).map((raw) =>
      toEntry(raw, contentType, response.serverUrl, context),
    )
    return { response, entries }
  }

  /**
   * Validates an optional locale.
   * @param locale - The requested locale.
   * @returns The locale, or `undefined`.
   */
  const optionalLocale = (locale: unknown): string | undefined =>
    locale === undefined ? undefined : assertNonEmptyString(locale, 'locale')

  return {
    async getEntry<T = Record<string, unknown>>(
      id: string,
      options: CmsGetEntryOptions = {},
    ): Promise<CmsEntry<T> | null> {
      if (typeof id !== 'string') throw new TypeError('id must be a string.')
      if (options.contentType === undefined) throw new TypeError(CONTENT_TYPE_REQUIRED)
      const contentType = assertContentType(options.contentType)
      const locale = optionalLocale(options.locale)
      // An empty ID filter would match every entry; nothing has an empty ID.
      if (id.trim() === '') return null
      // Strapi 4 IDs are integers: any other ID matches nothing (and would fail the query).
      if (version === 4 && !isNumericId(id)) return null
      const preview = options.preview === true
      const query = new URLSearchParams()
      query.set(filterParam([version === 5 ? 'documentId' : 'id']), id)
      appendReadOptions(query, locale, preview)
      appendPagination(query, 0, 1, false)
      const { entries } = await readEntries(contentType, query, {
        preview,
        operation: 'getEntry',
      })
      return (entries[0] ?? null) as CmsEntry<T> | null
    },

    async getEntryBySlug<T = Record<string, unknown>>(
      contentType: string,
      slug: string,
      options: CmsGetEntryBySlugOptions = {},
    ): Promise<CmsEntry<T> | null> {
      assertContentType(contentType)
      if (typeof slug !== 'string') throw new TypeError('slug must be a string.')
      const locale = optionalLocale(options.locale)
      if (slug.trim() === '') return null
      const preview = options.preview === true
      const query = new URLSearchParams()
      query.set(filterParam([slugField]), slug)
      appendReadOptions(query, locale, preview)
      appendSort(query, STRAPI_DEFAULT_SORT)
      appendPagination(query, 0, 1, false)
      const context: StrapiRequestContext = { preview, operation: 'getEntryBySlug' }
      const { entries } = await readEntries(contentType, query, context)
      const entry = entries[0]
      if (!entry) return null
      // An entry without the slug attribute means the filter was not applied
      // (older Strapi drops filters on unknown attributes): never serve it as the match.
      if (typeof entry.fields[slugField] !== 'string') {
        throw strapiFailure(
          context.operation,
          'StrapiSlugFieldMissing',
          new StrapiApiError(
            `Strapi returned a ${contentType} entry without a text \`${slugField}\` attribute, so ` +
              `the slug filter was not applied: add a \`${slugField}\` attribute (a UID field) to ` +
              `the content type, or bond createProvider({ slugField: '<the attribute holding the slug>' }).`,
            { code: 'SlugFieldMissing' },
          ),
        )
      }
      return entry as CmsEntry<T>
    },

    async listEntries<T = Record<string, unknown>>(
      options: CmsQueryOptions,
    ): Promise<CmsListResult<T>> {
      if (!isRecord(options)) throw new TypeError('listEntries options must be an object.')
      const contentType = assertContentType(options.contentType)
      const locale = optionalLocale(options.locale)
      const paging = resolvePaging(options.limit, options.offset)
      const sort = sortExpressions(options.orderBy)
      const preview = options.preview === true

      const query = new URLSearchParams()
      appendFilters(query, options.filters)
      appendReadOptions(query, locale, preview)
      appendSort(query, sort)
      // Strapi serves at least one entry per page; a limit of 0 still asks for the total.
      appendPagination(query, paging.offset, Math.max(paging.limit, 1), true)

      const { response, entries } = await readEntries(contentType, query, {
        preview,
        operation: 'listEntries',
      })

      if (!Array.isArray(response.data)) {
        // A single type: one entry (or none) and no server-side paging.
        return {
          items: entries.slice(paging.offset, paging.offset + paging.limit) as CmsEntry<T>[],
          total: entries.length,
          limit: paging.limit,
          offset: paging.offset,
        }
      }

      const pagination = isRecord(response.meta.pagination) ? response.meta.pagination : {}
      const total =
        typeof pagination.total === 'number' &&
        Number.isSafeInteger(pagination.total) &&
        pagination.total >= 0
          ? pagination.total
          : undefined
      // Strapi caps a page at its api.rest.maxLimit (100 by default): report the size it applied.
      const served =
        typeof pagination.limit === 'number' &&
        Number.isSafeInteger(pagination.limit) &&
        pagination.limit > 0
          ? Math.min(pagination.limit, paging.limit)
          : paging.limit
      const limit = paging.limit === 0 ? 0 : served
      return {
        items: entries.slice(0, limit) as CmsEntry<T>[],
        ...(total === undefined ? {} : { total }),
        limit,
        offset: paging.offset,
      }
    },

    async getAsset(id: string): Promise<CmsAsset | null> {
      if (typeof id !== 'string') throw new TypeError('id must be a string.')
      // Upload files have integer IDs: any other ID matches nothing (and would fail the query).
      if (!isNumericId(id)) return null
      const query = new URLSearchParams()
      query.set(filterParam(['id']), id)
      const { files, serverUrl } = await strapiFiles(query, {
        preview: false,
        operation: 'getAsset',
      })
      const file = files[0]
      if (file === undefined) return null
      const record = isV4Entity(file) ? flattenEntity(file) : file
      return isRecord(record) ? toAsset(record, serverUrl) : null
    },
  }
}

/**
 * The Strapi 5 CMS provider with the default slug attribute (`slug`). Reads
 * its configuration from the environment on every call. For a Strapi 4
 * server, bond `createProvider({ version: 4 })` instead.
 */
export const provider: CmsProvider = createProvider()
