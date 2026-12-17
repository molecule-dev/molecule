/**
 * Mapping from Confluence page and search objects to the
 * `@molecule/api-documents` shapes.
 *
 * @module
 */

import type { DocumentPage, DocumentPageList } from '@molecule/api-documents'

import { ConfluenceApiError, confluenceFailure, isRecord } from './client.js'
import type { ConfluenceRequestConfig } from './types.js'

/** The page statuses read as archived: in the trash, or archived in Confluence. */
export const CONFLUENCE_ARCHIVED_STATUSES: readonly string[] = ['trashed', 'archived']

/**
 * Reports and builds the error for a response that is not the expected object.
 * @param operation - The `DocumentsProvider` operation.
 * @param what - What was expected (`'a page'`, `'a list'`).
 * @param body - The offending value.
 * @returns The tracked error, to throw.
 */
export const invalidResponse = (
  operation: string,
  what: string,
  body: unknown,
): ConfluenceApiError =>
  confluenceFailure(
    operation,
    'ConfluenceInvalidResponse',
    new ConfluenceApiError(`Confluence returned something that is not ${what}`, { body }),
  )

/**
 * Reads a non-empty string field.
 * @param value - The field.
 * @returns The string, or `undefined`.
 */
const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Builds the link that opens content in Confluence: the site base the
 * response names (`_links.base`) or the configured site, plus the content's
 * relative web UI path.
 *
 * @param base - The response's `_links.base`.
 * @param webui - The content's relative web UI path (`/spaces/ENG/pages/123/Title`).
 * @param config - The configuration, for the fallback site URL.
 * @returns The absolute URL, or `undefined` without a usable path.
 */
export const contentUrl = (
  base: unknown,
  webui: unknown,
  config: ConfluenceRequestConfig,
): string | undefined => {
  if (typeof webui !== 'string' || !webui.startsWith('/') || webui.startsWith('//')) {
    return undefined
  }
  const site =
    typeof base === 'string' && base.startsWith('https://')
      ? base.replace(/\/+$/, '')
      : config.siteUrl
  return `${site}${webui}`
}

/**
 * Whether a status means archived (see {@link CONFLUENCE_ARCHIVED_STATUSES}).
 * @param status - The content's `status`.
 * @returns `true` when archived, `false` when current, `undefined` otherwise.
 */
export const archivedOf = (status: unknown): boolean | undefined =>
  typeof status !== 'string'
    ? undefined
    : CONFLUENCE_ARCHIVED_STATUSES.includes(status)
      ? true
      : status === 'current'
        ? false
        : undefined

/**
 * Maps a REST API v2 page object to a `DocumentPage`. Confluence pages have
 * no properties beyond the title, so `properties` is never set.
 *
 * @param raw - A page object.
 * @param config - The configuration, for the page link.
 * @param operation - The operation, for the error.
 * @returns The page.
 * @throws {ConfluenceApiError} When `raw` is not a page.
 */
export const toDocumentPage = (
  raw: unknown,
  config: ConfluenceRequestConfig,
  operation: string,
): DocumentPage => {
  if (!isRecord(raw) || stringOf(raw.id) === undefined) {
    throw invalidResponse(operation, 'a page', raw)
  }
  const links = isRecord(raw._links) ? raw._links : {}
  const url = contentUrl(links.base, links.webui, config)
  const parentId = stringOf(raw.parentId)
  const archived = archivedOf(raw.status)
  const createdAt = stringOf(raw.createdAt)
  const updatedAt = isRecord(raw.version) ? stringOf(raw.version.createdAt) : undefined
  return {
    id: String(raw.id),
    title: typeof raw.title === 'string' ? raw.title : '',
    ...(url ? { url } : {}),
    ...(parentId ? { parentId } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }
}

/**
 * Reads the cursor of the next page of CQL search results from the
 * response's `_links.next` (`/rest/api/search?cql=…&cursor=…`).
 * @param data - The search response.
 * @returns The cursor, or `undefined` on the last page.
 */
const nextSearchCursor = (data: Record<string, unknown>): string | undefined => {
  const next = isRecord(data._links) ? stringOf(data._links.next) : undefined
  if (!next) return undefined
  try {
    return new URL(next, 'https://confluence.invalid').searchParams.get('cursor') || undefined
  } catch (_error) {
    // Intentional: a next link that is not a URL carries no cursor; this is the last page.
    return undefined
  }
}

/**
 * Maps a CQL search response (REST API v1 `/search`) to a list of pages.
 * Results carry no parent or creation time; `updatedAt` is the last
 * modification time.
 *
 * @param data - The search response.
 * @param config - The configuration, for links.
 * @param operation - The operation, for the error.
 * @returns The pages and the next cursor.
 * @throws {ConfluenceApiError} When the response is not a list of content results.
 */
export const toSearchPageList = (
  data: Record<string, unknown>,
  config: ConfluenceRequestConfig,
  operation: string,
): DocumentPageList => {
  if (!Array.isArray(data.results)) throw invalidResponse(operation, 'a list', data)
  const base = isRecord(data._links) ? data._links.base : undefined
  const items = data.results.map((result: unknown): DocumentPage => {
    const content = isRecord(result) ? result.content : undefined
    if (!isRecord(result) || !isRecord(content) || stringOf(content.id) === undefined) {
      throw invalidResponse(operation, 'a content search result', result)
    }
    const links = isRecord(content._links) ? content._links : {}
    const url = contentUrl(base, links.webui ?? result.url, config)
    const archived = archivedOf(content.status)
    const updatedAt = stringOf(result.lastModified)
    return {
      id: String(content.id),
      title: typeof content.title === 'string' ? content.title : '',
      ...(url ? { url } : {}),
      ...(archived !== undefined ? { archived } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    }
  })
  const nextCursor = nextSearchCursor(data)
  return { items, ...(nextCursor ? { nextCursor } : {}) }
}
