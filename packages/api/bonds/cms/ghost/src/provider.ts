/**
 * Ghost provider implementation of the `CmsProvider` interface.
 *
 * @module
 */

import type {
  CmsEntry,
  CmsGetEntryBySlugOptions,
  CmsGetEntryOptions,
  CmsListResult,
  CmsProvider,
  CmsQueryOptions,
} from '@molecule/api-cms'

import { GhostApiError, ghostBrowse, ghostFailure } from './client.js'
import { ghostPreviewUnavailableError } from './config.js'
import {
  assertNonEmptyString,
  assertResource,
  canQuoteNql,
  filterClauses,
  GHOST_RESOURCES,
  isRecord,
  localeTagClause,
  orderParam,
  planPages,
  quoteNql,
  resolvePaging,
} from './query.js'
import type { GhostProviderOptions, GhostRequestContext, GhostResource } from './types.js'

/** The related data requested with each resource (`include`). */
const INCLUDES: Readonly<Record<GhostResource, string>> = {
  posts: 'authors,tags',
  pages: 'authors,tags',
  tags: 'count.posts',
  authors: 'count.posts',
}

/**
 * Picks a value when it is a non-empty string.
 * @param value - Any value.
 * @returns The string, or `undefined`.
 */
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Refuses a draft read: the Content API has no drafts, and answering with
 * published content would hide that.
 * @param preview - The `preview` option.
 * @throws {Error} A tagged 503 `config.notConfigured` error when `preview` is `true`.
 */
const refusePreview = (preview: unknown): void => {
  if (preview === true) throw ghostPreviewUnavailableError()
}

/**
 * Creates a Ghost CMS provider.
 *
 * @param options - Whether `locale` filters posts and pages by Ghost's
 *   `#<locale>` internal-tag convention.
 * @returns A provider implementing `CmsProvider` (without `getAsset`: Ghost
 *   images are plain URLs inside the fields).
 * @throws {TypeError} When `localeTags` is not a boolean.
 */
export const createProvider = (options: GhostProviderOptions = {}): CmsProvider => {
  if (options.localeTags !== undefined && typeof options.localeTags !== 'boolean') {
    throw new TypeError(
      `localeTags must be true or false, got ${JSON.stringify(options.localeTags)}.`,
    )
  }
  const localeTags = options.localeTags === true

  /**
   * Checks the `locale` option. With `localeTags` it must also fit a tag slug.
   * @param value - The `locale` option.
   * @returns The locale, or `undefined` when not given.
   * @throws {TypeError} When the locale is invalid.
   */
  const readLocale = (value: unknown): string | undefined => {
    if (value === undefined) return undefined
    const locale = assertNonEmptyString(value, 'locale')
    if (localeTags) localeTagClause(locale)
    return locale
  }

  /**
   * The language scope of a read: with `localeTags`, posts and pages in the
   * requested locale; otherwise no scope (Ghost has no per-entry locale).
   * @param resource - The resource being read.
   * @param locale - The requested locale.
   * @returns The NQL clauses to add, and the locale to report on entries.
   */
  const localeScope = (
    resource: GhostResource,
    locale: string | undefined,
  ): { clauses: string[]; locale?: string } =>
    localeTags && locale !== undefined && (resource === 'posts' || resource === 'pages')
      ? { clauses: [localeTagClause(locale)], locale }
      : { clauses: [] }

  /**
   * Maps a Ghost resource object to a `CmsEntry`.
   * @param raw - One item of a browse response.
   * @param resource - The resource it came from.
   * @param context - The request context, for failure reports.
   * @param locale - The locale the read was scoped to, if any.
   * @returns The entry; `fields` is the whole Ghost object.
   * @throws {GhostApiError} When the item is not an object with an ID.
   */
  const toEntry = (
    raw: unknown,
    resource: GhostResource,
    context: GhostRequestContext,
    locale: string | undefined,
  ): CmsEntry => {
    const id = isRecord(raw) ? nonEmptyString(raw.id) : undefined
    if (!isRecord(raw) || !id) {
      throw ghostFailure(
        context.operation,
        'GhostInvalidResponse',
        new GhostApiError(`Ghost returned a ${resource} item without an id`, { body: raw }),
      )
    }
    const slug = nonEmptyString(raw.slug)
    const createdAt = nonEmptyString(raw.created_at)
    const updatedAt = nonEmptyString(raw.updated_at)
    const publishedAt = nonEmptyString(raw.published_at)
    return {
      id,
      contentType: resource,
      ...(slug ? { slug } : {}),
      ...(locale ? { locale } : {}),
      fields: { ...raw },
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    }
  }

  /**
   * Reads the first match of a one-record browse.
   * @param resource - The resource to browse.
   * @param clauses - The NQL clauses, joined with `+` (AND).
   * @param locale - The requested locale.
   * @param context - The request context.
   * @returns The entry, or `null` when nothing matches.
   */
  const readOne = async <T>(
    resource: GhostResource,
    clauses: string[],
    locale: string | undefined,
    context: GhostRequestContext,
  ): Promise<CmsEntry<T> | null> => {
    const scope = localeScope(resource, locale)
    const query = new URLSearchParams({
      filter: [...clauses, ...scope.clauses].join('+'),
      limit: '1',
      include: INCLUDES[resource],
    })
    const page = await ghostBrowse(resource, query, context)
    if (page.items.length === 0) return null
    return toEntry(page.items[0], resource, context, scope.locale) as CmsEntry<T>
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
          : assertResource(options.contentType, 'contentType')
      const locale = readLocale(options.locale)
      refusePreview(options.preview)
      // No Ghost ID is empty or ends with a backslash (NQL cannot quote those).
      if (id.trim() === '' || !canQuoteNql(id)) return null
      const clause = `id:${quoteNql(id, 'id')}`
      const context: GhostRequestContext = { operation: 'getEntry' }
      const resources = contentType ? [contentType] : GHOST_RESOURCES
      const found = await Promise.all(
        resources.map((resource) => readOne<T>(resource, [clause], locale, context)),
      )
      return found.find((entry) => entry !== null) ?? null
    },

    async getEntryBySlug<T = Record<string, unknown>>(
      contentType: string,
      slug: string,
      options: CmsGetEntryBySlugOptions = {},
    ): Promise<CmsEntry<T> | null> {
      const resource = assertResource(contentType, 'contentType')
      if (typeof slug !== 'string') throw new TypeError('slug must be a string.')
      const locale = readLocale(options.locale)
      refusePreview(options.preview)
      // Ghost slugs are never empty and never contain a backslash.
      if (slug.trim() === '' || !canQuoteNql(slug)) return null
      return readOne<T>(resource, [`slug:${quoteNql(slug, 'slug')}`], locale, {
        operation: 'getEntryBySlug',
      })
    },

    async listEntries<T = Record<string, unknown>>(
      options: CmsQueryOptions,
    ): Promise<CmsListResult<T>> {
      if (!isRecord(options)) throw new TypeError('listEntries options must be an object.')
      const resource = assertResource(options.contentType, 'contentType')
      const locale = readLocale(options.locale)
      const paging = resolvePaging(options.limit, options.offset)
      const order = orderParam(options.orderBy)
      const clauses = filterClauses(options.filters)
      refusePreview(options.preview)

      const scope = localeScope(resource, locale)
      const filter = [...clauses, ...scope.clauses].join('+')
      const query = new URLSearchParams({ include: INCLUDES[resource], order })
      if (filter) query.set('filter', filter)

      const context: GhostRequestContext = { operation: 'listEntries' }
      const plan = planPages(paging.offset, paging.limit)
      const collected: unknown[] = []
      let total: number | undefined
      for (let page = plan.firstPage; page <= plan.lastPage; page++) {
        query.set('limit', String(plan.size))
        query.set('page', String(page))
        const result = await ghostBrowse(resource, query, context)
        if (
          (result.limit !== undefined && result.limit !== plan.size) ||
          result.items.length > plan.size
        ) {
          throw ghostFailure(
            context.operation,
            'GhostPageSizeMismatch',
            new GhostApiError(
              `Ghost answered a page of ${plan.size} ${resource} with page size ${result.limit ?? result.items.length}, so the requested window cannot be located`,
              { body: { limit: result.limit, items: result.items.length } },
            ),
          )
        }
        if (page === plan.firstPage) total = result.total
        collected.push(...result.items)
        // A short page is the last one: there is nothing after it.
        if (result.items.length < plan.size) break
      }

      const skip = paging.offset - (plan.firstPage - 1) * plan.size
      const items = collected
        .slice(skip, skip + paging.limit)
        .map((raw) => toEntry(raw, resource, context, scope.locale))
      return {
        items: items as CmsEntry<T>[],
        ...(total !== undefined ? { total } : {}),
        limit: paging.limit,
        offset: paging.offset,
      }
    },
  }
}

/**
 * The Ghost CMS provider with default options (`locale` does not filter).
 * Reads its configuration from the environment on every call.
 */
export const provider: CmsProvider = createProvider()
