/**
 * Notion provider implementation of the `DocumentsProvider` interface.
 *
 * @module
 */

import type {
  CreatePageParams,
  DocumentBlock,
  DocumentBlockList,
  DocumentPage,
  DocumentPageList,
  DocumentsProvider,
  GetBlocksOptions,
  QueryDatabaseOptions,
  SearchOptions,
  UpdatePageParams,
} from '@molecule/api-documents'

import { isRecord, notionFailure, notionRequest, notionSend } from './client.js'
import { parseNotionId, requireNotionId } from './ids.js'
import {
  resultsOf,
  richText,
  toDocumentBlock,
  toDocumentBlockList,
  toDocumentPage,
  toDocumentPageList,
  toNotionBlock,
  withoutTitleValues,
} from './mapping.js'

/** The largest page size Notion returns; a larger `limit` is clamped to it. */
export const NOTION_MAX_PAGE_SIZE = 100

/** The most blocks Notion accepts in one request; longer lists are sent in batches. */
export const NOTION_MAX_BLOCKS_PER_REQUEST = 100

/**
 * Splits a list into batches.
 * @param items - The list.
 * @param size - The batch size.
 * @returns The batches, in order.
 */
const batches = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = []
  for (let start = 0; start < items.length; start += size)
    out.push(items.slice(start, start + size))
  return out
}

/**
 * Validates paging options and maps them to Notion's `page_size` / `start_cursor`.
 * @param options - The options as given.
 * @param operation - The operation, for errors.
 * @returns The page size (clamped to {@link NOTION_MAX_PAGE_SIZE}) and cursor, when given.
 * @throws {TypeError} When the options, `limit` or `cursor` are malformed.
 */
const paging = (
  options: unknown,
  operation: string,
): { options: Record<string, unknown>; pageSize?: number; cursor?: string } => {
  if (options === undefined) return { options: {} }
  if (!isRecord(options)) throw new TypeError(`${operation} options must be an object.`)
  const { limit, cursor } = options
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
    throw new TypeError(`limit must be a positive integer; got ${String(limit)}.`)
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor === '')) {
    throw new TypeError(
      'cursor must be the nextCursor of the previous page (omit it for the first page).',
    )
  }
  return {
    options,
    ...(limit !== undefined ? { pageSize: Math.min(limit, NOTION_MAX_PAGE_SIZE) } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

/**
 * Appends Notion block objects to a page or block, in batches, in order.
 * @param blockId - The page or block id.
 * @param children - The Notion block objects.
 * @param operation - The operation, reported with any failure.
 * @returns The created blocks.
 * @throws {NotionApiError} When Notion rejects a batch (earlier batches stay written).
 */
const appendChildren = async (
  blockId: string,
  children: readonly Record<string, unknown>[],
  operation: string,
): Promise<DocumentBlock[]> => {
  const created: DocumentBlock[] = []
  for (const batch of batches(children, NOTION_MAX_BLOCKS_PER_REQUEST)) {
    // Sequential on purpose: each batch lands after the previous one, keeping the order.
    const data = await notionRequest(
      'PATCH',
      `/blocks/${encodeURIComponent(blockId)}/children`,
      operation,
      { body: { children: batch } },
    )
    created.push(...resultsOf(data, operation).map((raw) => toDocumentBlock(raw, operation)))
  }
  return created
}

/**
 * Checks an optional properties argument.
 * @param properties - The argument as given.
 * @returns The properties, or `undefined`.
 * @throws {TypeError} When it is not an object.
 */
const optionalProperties = (properties: unknown): Record<string, unknown> | undefined => {
  if (properties === undefined) return undefined
  if (!isRecord(properties)) {
    throw new TypeError(
      "properties must be an object of Notion property values, such as { Status: { status: { name: 'Done' } } }.",
    )
  }
  return properties
}

/**
 * The Notion documents provider. Reads `NOTION_API_KEY` (and
 * `NOTION_BASE_URL`) from the environment on every call.
 */
export const provider: DocumentsProvider = {
  name: 'notion',

  async getPage(id: string): Promise<DocumentPage | null> {
    if (typeof id !== 'string') throw new TypeError('id must be a string.')
    // A string holding no Notion id names no page.
    const pageId = parseNotionId(id)
    if (!pageId) return null
    const result = await notionSend('GET', `/pages/${pageId}`)
    if (!result.ok) {
      if (result.error.status === 404 && result.error.code === 'object_not_found') return null
      throw notionFailure('getPage', result.failure, result.error)
    }
    return toDocumentPage(result.data, 'getPage')
  },

  async createPage(params: CreatePageParams): Promise<DocumentPage> {
    if (!isRecord(params)) throw new TypeError('createPage params must be an object.')
    const parentId = requireNotionId(params.parentId, 'parentId')
    const parentType = params.parentType ?? 'page'
    if (parentType !== 'page' && parentType !== 'database') {
      throw new TypeError("parentType must be 'page' or 'database'.")
    }
    if (typeof params.title !== 'string') throw new TypeError('title must be a string.')
    const extra = withoutTitleValues(optionalProperties(params.properties) ?? {})
    if (parentType === 'page' && Object.keys(extra).length > 0) {
      throw new TypeError(
        `properties apply only to a page in a database (parentType: 'database'); a page under ` +
          `a page has only its title. Got: ${Object.keys(extra).join(', ')}.`,
      )
    }
    if (params.blocks !== undefined && !Array.isArray(params.blocks)) {
      throw new TypeError('blocks must be an array of blocks.')
    }
    // Every block and the title are checked before the first request.
    const children = (params.blocks ?? []).map(toNotionBlock)
    const title = richText(params.title, 'title')
    const [first = [], ...rest] = batches(children, NOTION_MAX_BLOCKS_PER_REQUEST)

    const data = await notionRequest('POST', '/pages', 'createPage', {
      body: {
        parent: parentType === 'database' ? { database_id: parentId } : { page_id: parentId },
        // `title` is the title property's id in every database, and its name under a page.
        properties: { ...extra, title: { title } },
        ...(first.length > 0 ? { children: first } : {}),
      },
    })
    const page = toDocumentPage(data, 'createPage')
    if (rest.length > 0) await appendChildren(page.id, rest.flat(), 'createPage')
    return page
  },

  async updatePage(id: string, params: UpdatePageParams): Promise<DocumentPage> {
    const pageId = requireNotionId(id, 'id')
    if (!isRecord(params)) throw new TypeError('updatePage params must be an object.')
    const { title, archived } = params
    const properties = optionalProperties(params.properties)
    if (title !== undefined && typeof title !== 'string') {
      throw new TypeError('title must be a string.')
    }
    if (archived !== undefined && typeof archived !== 'boolean') {
      throw new TypeError('archived must be true or false.')
    }
    const body: Record<string, unknown> = {}
    if (title !== undefined) {
      body.properties = {
        ...withoutTitleValues(properties ?? {}),
        title: { title: richText(title, 'title') },
      }
    } else if (properties !== undefined) {
      body.properties = properties
    }
    if (archived !== undefined) body.archived = archived
    const data = await notionRequest('PATCH', `/pages/${pageId}`, 'updatePage', { body })
    return toDocumentPage(data, 'updatePage')
  },

  async archivePage(id: string): Promise<void> {
    const pageId = requireNotionId(id, 'id')
    const result = await notionSend('PATCH', `/pages/${pageId}`, { body: { archived: true } })
    if (result.ok) return
    // Notion refuses to edit an archived page; that page is already where the caller wants it.
    if (result.error.status === 400 && result.error.code === 'validation_error') {
      const current = await notionSend('GET', `/pages/${pageId}`)
      if (current.ok && toDocumentPage(current.data, 'archivePage').archived === true) return
    }
    throw notionFailure('archivePage', result.failure, result.error)
  },

  async getBlocks(pageId: string, options?: GetBlocksOptions): Promise<DocumentBlockList> {
    const blockId = requireNotionId(pageId, 'pageId')
    const { pageSize, cursor } = paging(options, 'getBlocks')
    const query = new URLSearchParams()
    if (pageSize !== undefined) query.set('page_size', String(pageSize))
    if (cursor !== undefined) query.set('start_cursor', cursor)
    const data = await notionRequest('GET', `/blocks/${blockId}/children`, 'getBlocks', { query })
    return toDocumentBlockList(data, 'getBlocks')
  },

  async appendBlocks(pageId: string, blocks: readonly DocumentBlock[]): Promise<DocumentBlock[]> {
    const blockId = requireNotionId(pageId, 'pageId')
    if (!Array.isArray(blocks)) throw new TypeError('blocks must be an array of blocks.')
    // Every block is checked before the first request.
    const children = blocks.map(toNotionBlock)
    return appendChildren(blockId, children, 'appendBlocks')
  },

  async search(query: string, options?: SearchOptions): Promise<DocumentPageList> {
    if (typeof query !== 'string') {
      throw new TypeError(
        "query must be a string ('' lists everything shared with the integration).",
      )
    }
    const { options: given, pageSize, cursor } = paging(options, 'search')
    const { filter } = given
    if (filter !== undefined && filter !== 'page' && filter !== 'database') {
      throw new TypeError("filter must be 'page' or 'database'.")
    }
    const data = await notionRequest('POST', '/search', 'search', {
      body: {
        ...(query !== '' ? { query } : {}),
        ...(filter !== undefined ? { filter: { property: 'object', value: filter } } : {}),
        ...(pageSize !== undefined ? { page_size: pageSize } : {}),
        ...(cursor !== undefined ? { start_cursor: cursor } : {}),
      },
    })
    return toDocumentPageList(data, 'search')
  },

  async queryDatabase(
    databaseId: string,
    options?: QueryDatabaseOptions,
  ): Promise<DocumentPageList> {
    const id = requireNotionId(databaseId, 'databaseId')
    const { options: given, pageSize, cursor } = paging(options, 'queryDatabase')
    const { filter, sorts } = given
    if (filter !== undefined && !isRecord(filter)) {
      throw new TypeError(
        "filter must be a Notion filter object, such as { property: 'Status', status: { equals: 'Done' } }.",
      )
    }
    if (sorts !== undefined && (!Array.isArray(sorts) || !sorts.every(isRecord))) {
      throw new TypeError(
        "sorts must be an array of Notion sort objects, such as [{ property: 'Due', direction: 'ascending' }].",
      )
    }
    const data = await notionRequest('POST', `/databases/${id}/query`, 'queryDatabase', {
      body: {
        ...(filter !== undefined ? { filter } : {}),
        ...(sorts !== undefined ? { sorts } : {}),
        ...(pageSize !== undefined ? { page_size: pageSize } : {}),
        ...(cursor !== undefined ? { start_cursor: cursor } : {}),
      },
    })
    return toDocumentPageList(data, 'queryDatabase')
  },
}
