/**
 * Confluence provider implementation of the `DocumentsProvider` interface.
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
  SearchOptions,
  UpdatePageParams,
} from '@molecule/api-documents'

import { appendStorage, assembleStorage, readBlocks, toStoragePiece } from './blocks.js'
import {
  ConfluenceApiError,
  confluenceFailure,
  confluenceRequest,
  confluenceSend,
  isRecord,
} from './client.js'
import { resolveConfluenceConfig } from './config.js'
import { queryWords, titleSearchCql } from './cql.js'
import { parseConfluenceId, requireConfluenceId } from './ids.js'
import { archivedOf, invalidResponse, toDocumentPage, toSearchPageList } from './mapping.js'
import { StorageParseError } from './storage.js'
import type { ConfluenceRequestConfig } from './types.js'

/** The `getBlocks()` page size when no `limit` is given. */
export const CONFLUENCE_DEFAULT_BLOCK_PAGE_SIZE = 100

/** The largest `getBlocks()` page size; a larger `limit` is clamped to it. */
export const CONFLUENCE_MAX_BLOCK_PAGE_SIZE = 1000

/** The largest `search()` page size; a larger `limit` is clamped to it. */
export const CONFLUENCE_MAX_SEARCH_PAGE_SIZE = 100

/** The longest page title Confluence accepts, in characters. */
export const CONFLUENCE_MAX_TITLE_LENGTH = 255

/** The statuses pages are read in: current, archived, and in the trash. */
const READ_STATUSES: readonly string[] = ['current', 'archived', 'trashed']

/** A `getBlocks()` cursor: the page version, then the index of the next block. */
const BLOCK_CURSOR = /^([1-9]\d{0,9}):([1-9]\d{0,9})$/

/**
 * The REST API v2 path of a page.
 * @param id - A validated page id.
 * @returns The path.
 */
const pagePath = (id: string): string => `/pages/${id}`

/**
 * The query of a page read: every status a page can be read in, and the
 * storage-format body when needed.
 * @param body - Whether to include the body.
 * @returns The query parameters.
 */
const pageQuery = (body: boolean): URLSearchParams => {
  const query = new URLSearchParams()
  if (body) query.set('body-format', 'storage')
  for (const status of READ_STATUSES) query.append('status', status)
  return query
}

/**
 * Reports and builds an error the bond raises itself (no request failed).
 * @param operation - The operation.
 * @param failure - The failure class reported to telemetry.
 * @param message - What went wrong and how to fix it.
 * @param code - The error code.
 * @returns The tracked error, to throw.
 */
const bondError = (
  operation: string,
  failure: string,
  message: string,
  code: string,
): ConfluenceApiError =>
  confluenceFailure(operation, failure, new ConfluenceApiError(message, { code }))

/**
 * Whether a page is in the space the bond is confined to (always, when unconfined).
 * @param config - The configuration.
 * @param page - A page object.
 * @returns `true` when the bond may use the page.
 */
const inSpace = (config: ConfluenceRequestConfig, page: Record<string, unknown>): boolean =>
  config.spaceId === undefined || page.spaceId === config.spaceId

/**
 * Whether a page is archived (in the trash, or archived in Confluence).
 * @param page - A page object.
 * @returns `true` when archived.
 */
const isArchived = (page: Record<string, unknown>): boolean => archivedOf(page.status) === true

/**
 * Reads a page, refusing one outside `CONFLUENCE_SPACE_ID`.
 * @param config - The configuration.
 * @param id - A validated page id.
 * @param operation - The operation, reported with any failure.
 * @param body - Whether to include the storage-format body.
 * @returns The page object.
 * @throws {ConfluenceApiError} When the page cannot be read or is outside the space.
 */
const readPage = async (
  config: ConfluenceRequestConfig,
  id: string,
  operation: string,
  body: boolean,
): Promise<Record<string, unknown>> => {
  const page = await confluenceRequest(config, 'GET', pagePath(id), operation, {
    query: pageQuery(body),
  })
  if (!inSpace(config, page)) {
    throw bondError(
      operation,
      'ConfluencePageOutsideSpace',
      `Confluence page ${id} is not in the space CONFLUENCE_SPACE_ID names; this bond is confined to that space.`,
      'PAGE_OUTSIDE_SPACE',
    )
  }
  return page
}

/**
 * The version number of a page read.
 * @param page - A page object.
 * @param operation - The operation, for the error.
 * @returns The version number.
 * @throws {ConfluenceApiError} When the page has no version.
 */
const versionOf = (page: Record<string, unknown>, operation: string): number => {
  const number = isRecord(page.version) ? page.version.number : undefined
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
    throw invalidResponse(operation, 'a page with a version number', page)
  }
  return number
}

/**
 * The storage-format body of a page read with `body-format=storage`.
 * @param page - A page object.
 * @param operation - The operation, for the error.
 * @returns The body.
 * @throws {ConfluenceApiError} When the page has no storage-format body.
 */
const storageOf = (page: Record<string, unknown>, operation: string): string => {
  const value =
    isRecord(page.body) && isRecord(page.body.storage) ? page.body.storage.value : undefined
  if (typeof value !== 'string') {
    throw invalidResponse(operation, 'a page with a storage-format body', page)
  }
  return value
}

/**
 * Reads the blocks of a page body.
 * @param storage - The body.
 * @param operation - The operation, for the error.
 * @returns The blocks.
 * @throws {ConfluenceApiError} When the body is not well-formed storage format.
 */
const bodyBlocks = (storage: string, operation: string): DocumentBlock[] => {
  try {
    return readBlocks(storage)
  } catch (error) {
    if (!(error instanceof StorageParseError)) throw error
    throw confluenceFailure(
      operation,
      'ConfluenceInvalidStorage',
      new ConfluenceApiError(
        `Confluence returned a page body that is not well-formed storage format: ${error.message}`,
        { cause: error },
      ),
    )
  }
}

/**
 * Writes a page as current with a new body and the next version number.
 * Confluence refuses the write when the page changed since `page` was read,
 * so nothing written meanwhile is overwritten.
 * @param config - The configuration.
 * @param id - A validated page id.
 * @param page - The page as read (its title and version are kept).
 * @param storage - The new body.
 * @param operation - The operation, reported with any failure.
 * @returns The page after the write.
 */
const putPage = async (
  config: ConfluenceRequestConfig,
  id: string,
  page: Record<string, unknown>,
  storage: string,
  operation: string,
): Promise<Record<string, unknown>> =>
  confluenceRequest(config, 'PUT', pagePath(id), operation, {
    body: {
      id,
      status: 'current',
      title: typeof page.title === 'string' ? page.title : '',
      body: { representation: 'storage', value: storage },
      version: { number: versionOf(page, operation) + 1 },
    },
  })

/**
 * Checks a page title.
 * @param title - The title as given.
 * @returns The title.
 * @throws {TypeError} When it is not a non-blank single line of at most
 *   {@link CONFLUENCE_MAX_TITLE_LENGTH} characters.
 */
const checkedTitle = (title: unknown): string => {
  if (typeof title !== 'string') throw new TypeError('title must be a string.')
  if (title.trim() === '') {
    throw new TypeError('title must not be blank: every Confluence page has a title.')
  }
  if (/\p{Cc}/u.test(title)) {
    throw new TypeError(
      'title must be one line of text, without line breaks or control characters.',
    )
  }
  if (title.length > CONFLUENCE_MAX_TITLE_LENGTH) {
    throw new TypeError(
      `title is ${title.length} characters; Confluence allows at most ${CONFLUENCE_MAX_TITLE_LENGTH}.`,
    )
  }
  return title
}

/**
 * Checks an optional properties argument: Confluence pages have none
 * besides the title, so only an empty object is accepted.
 * @param properties - The argument as given.
 * @throws {TypeError} When it is not an object, or names any property.
 */
const checkNoProperties = (properties: unknown): void => {
  if (properties === undefined) return
  if (!isRecord(properties)) throw new TypeError('properties must be an object.')
  const keys = Object.keys(properties)
  if (keys.length > 0) {
    throw new TypeError(
      `Confluence pages have no properties besides the title; got ${keys.slice(0, 10).join(', ')}. ` +
        'Set the title with title, and keep other fields in your own database.',
    )
  }
}

/**
 * Validates paging options.
 * @param options - The options as given.
 * @param operation - The operation, for errors.
 * @param max - The largest page size; a larger `limit` is clamped to it.
 * @returns The options, the page size (clamped) and the cursor, when given.
 * @throws {TypeError} When the options, `limit` or `cursor` are malformed.
 */
const paging = (
  options: unknown,
  operation: string,
  max: number,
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
    ...(limit !== undefined ? { pageSize: Math.min(limit, max) } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

/**
 * Reads a `getBlocks()` cursor.
 * @param cursor - The cursor as given.
 * @returns The page version it was issued for and the index of the next block.
 * @throws {TypeError} When it is not a cursor `getBlocks()` issued.
 */
const parseBlockCursor = (cursor: string): { version: number; offset: number } => {
  const match = BLOCK_CURSOR.exec(cursor)
  if (!match) {
    throw new TypeError(
      'cursor must be the nextCursor of the previous getBlocks() page (omit it for the first page).',
    )
  }
  return { version: Number(match[1]), offset: Number(match[2]) }
}

/**
 * Looks up the key of the space the bond is confined to (CQL names spaces by key).
 * @param config - The configuration.
 * @param spaceId - `CONFLUENCE_SPACE_ID`.
 * @returns The space key.
 * @throws {ConfluenceApiError} When the space cannot be read.
 */
const spaceKeyOf = async (config: ConfluenceRequestConfig, spaceId: string): Promise<string> => {
  const result = await confluenceSend(config, 'GET', `/spaces/${spaceId}`)
  if (!result.ok) {
    const { error } = result
    throw confluenceFailure(
      'search',
      result.failure,
      error.status === 404
        ? new ConfluenceApiError(
            'CONFLUENCE_SPACE_ID names no space this account can see (Confluence answered 404).',
            { status: 404, code: error.code, body: error.body },
          )
        : error,
    )
  }
  const { key } = result.data
  if (typeof key !== 'string' || key === '') {
    throw invalidResponse('search', 'a space with a key', result.data)
  }
  return key
}

/**
 * The Confluence documents provider. Reads its configuration
 * (`CONFLUENCE_DOMAIN`, `CONFLUENCE_EMAIL`, `CONFLUENCE_API_TOKEN`, and the
 * optional `CONFLUENCE_SPACE_ID` and `CONFLUENCE_BASE_URL`) from the
 * environment on every call. Has no `queryDatabase()`: the rows of a
 * Confluence database are not in its REST API.
 */
export const provider: DocumentsProvider = {
  name: 'confluence',

  async getPage(id: string): Promise<DocumentPage | null> {
    if (typeof id !== 'string') throw new TypeError('id must be a string.')
    const config = resolveConfluenceConfig()
    // A string holding no Confluence id names no page.
    const pageId = parseConfluenceId(id)
    if (!pageId) return null
    const result = await confluenceSend(config, 'GET', pagePath(pageId), {
      query: pageQuery(false),
    })
    if (!result.ok) {
      if (result.error.status === 404) return null
      throw confluenceFailure('getPage', result.failure, result.error)
    }
    if (!inSpace(config, result.data)) return null
    return toDocumentPage(result.data, config, 'getPage')
  },

  async createPage(params: CreatePageParams): Promise<DocumentPage> {
    const config = resolveConfluenceConfig()
    if (!isRecord(params)) throw new TypeError('createPage params must be an object.')
    const parentId = requireConfluenceId(params.parentId, 'parentId')
    const parentType = params.parentType ?? 'page'
    if (parentType === 'database') {
      throw new TypeError(
        "Confluence pages cannot be created inside a database: pass the id of a parent page, with parentType 'page' (the default).",
      )
    }
    if (parentType !== 'page') throw new TypeError("parentType must be 'page' or 'database'.")
    const title = checkedTitle(params.title)
    checkNoProperties(params.properties)
    if (params.blocks !== undefined && !Array.isArray(params.blocks)) {
      throw new TypeError('blocks must be an array of blocks.')
    }
    // Every block is checked before the first request.
    const storage = assembleStorage((params.blocks ?? []).map(toStoragePiece))

    const parent = await readPage(config, parentId, 'createPage', false)
    const { spaceId } = parent
    if (typeof spaceId !== 'string' || spaceId === '') {
      throw invalidResponse('createPage', 'a page with a space id', parent)
    }
    const data = await confluenceRequest(config, 'POST', '/pages', 'createPage', {
      body: {
        spaceId,
        status: 'current',
        title,
        parentId,
        body: { representation: 'storage', value: storage },
      },
    })
    return toDocumentPage(data, config, 'createPage')
  },

  async updatePage(id: string, params: UpdatePageParams): Promise<DocumentPage> {
    const config = resolveConfluenceConfig()
    const pageId = requireConfluenceId(id, 'id')
    if (!isRecord(params)) throw new TypeError('updatePage params must be an object.')
    const title = params.title === undefined ? undefined : checkedTitle(params.title)
    const { archived } = params
    if (archived !== undefined && typeof archived !== 'boolean') {
      throw new TypeError('archived must be true or false.')
    }
    checkNoProperties(params.properties)

    const restoring = archived === false
    let page = await readPage(config, pageId, 'updatePage', restoring)
    if (restoring && isArchived(page)) {
      // Writing a trashed page as current restores it; Confluence changes only its status.
      page = await putPage(config, pageId, page, storageOf(page, 'updatePage'), 'updatePage')
    }
    if (title !== undefined && title !== page.title) {
      if (isArchived(page)) {
        throw bondError(
          'updatePage',
          'ConfluencePageArchived',
          `Confluence page ${pageId} is archived; restore it in the same call with updatePage(id, { title, archived: false }).`,
          'PAGE_ARCHIVED',
        )
      }
      page = await confluenceRequest(config, 'PUT', `${pagePath(pageId)}/title`, 'updatePage', {
        body: { status: 'current', title },
      })
    }
    if (archived === true && !isArchived(page)) {
      // Deleting moves a page to the trash, where it can be restored.
      await confluenceRequest(config, 'DELETE', pagePath(pageId), 'updatePage')
      page = await readPage(config, pageId, 'updatePage', false)
    }
    return toDocumentPage(page, config, 'updatePage')
  },

  async archivePage(id: string): Promise<void> {
    const config = resolveConfluenceConfig()
    const pageId = requireConfluenceId(id, 'id')
    const page = await readPage(config, pageId, 'archivePage', false)
    if (isArchived(page)) return
    // Deleting moves a page to the trash (never `purge`, which would destroy it).
    const result = await confluenceSend(config, 'DELETE', pagePath(pageId))
    if (result.ok) return
    // The page may have been archived between the read and the delete.
    const again = await confluenceSend(config, 'GET', pagePath(pageId), { query: pageQuery(false) })
    if (again.ok && isArchived(again.data)) return
    throw confluenceFailure('archivePage', result.failure, result.error)
  },

  async getBlocks(pageId: string, options?: GetBlocksOptions): Promise<DocumentBlockList> {
    const config = resolveConfluenceConfig()
    const id = requireConfluenceId(pageId, 'pageId')
    const { pageSize, cursor } = paging(options, 'getBlocks', CONFLUENCE_MAX_BLOCK_PAGE_SIZE)
    const position = cursor === undefined ? undefined : parseBlockCursor(cursor)
    const page = await readPage(config, id, 'getBlocks', true)
    const version = versionOf(page, 'getBlocks')
    if (position && position.version !== version) {
      throw bondError(
        'getBlocks',
        'ConfluencePageChanged',
        `Confluence page ${id} changed (version ${position.version}, now ${version}) since this cursor was issued; read its blocks again from the first page.`,
        'PAGE_CHANGED',
      )
    }
    const blocks = bodyBlocks(storageOf(page, 'getBlocks'), 'getBlocks')
    const start = position?.offset ?? 0
    const end = start + (pageSize ?? CONFLUENCE_DEFAULT_BLOCK_PAGE_SIZE)
    return {
      blocks: blocks.slice(start, end),
      ...(end < blocks.length ? { nextCursor: `${version}:${end}` } : {}),
    }
  },

  async appendBlocks(pageId: string, blocks: readonly DocumentBlock[]): Promise<DocumentBlock[]> {
    const config = resolveConfluenceConfig()
    const id = requireConfluenceId(pageId, 'pageId')
    if (!Array.isArray(blocks)) throw new TypeError('blocks must be an array of blocks.')
    // Every block is checked before the first request.
    const pieces = blocks.map(toStoragePiece)
    if (pieces.length === 0) return []
    const page = await readPage(config, id, 'appendBlocks', true)
    if (isArchived(page)) {
      throw bondError(
        'appendBlocks',
        'ConfluencePageArchived',
        `Confluence page ${id} is archived; restore it first with updatePage(id, { archived: false }).`,
        'PAGE_ARCHIVED',
      )
    }
    const storage = appendStorage(storageOf(page, 'appendBlocks'), pieces)
    await putPage(config, id, page, storage, 'appendBlocks')
    return readBlocks(assembleStorage(pieces))
  },

  async search(query: string, options?: SearchOptions): Promise<DocumentPageList> {
    const config = resolveConfluenceConfig()
    if (typeof query !== 'string') {
      throw new TypeError("query must be a string ('' lists every page the account can see).")
    }
    const {
      options: given,
      pageSize,
      cursor,
    } = paging(options, 'search', CONFLUENCE_MAX_SEARCH_PAGE_SIZE)
    const { filter } = given
    if (filter !== undefined && filter !== 'page' && filter !== 'database') {
      throw new TypeError("filter must be 'page' or 'database'.")
    }
    const words = queryWords(query)
    // Only punctuation: no title in Confluence's index can match it.
    if (words.length === 0 && query.trim() !== '') return { items: [] }
    const spaceKey =
      config.spaceId === undefined ? undefined : await spaceKeyOf(config, config.spaceId)
    const cql = titleSearchCql({
      words,
      ...(filter !== undefined ? { filter } : {}),
      ...(spaceKey !== undefined ? { spaceKey } : {}),
    })
    const params = new URLSearchParams({ cql, excerpt: 'none' })
    if (pageSize !== undefined) params.set('limit', String(pageSize))
    if (cursor !== undefined) {
      params.set('cursor', cursor)
      params.set('next', 'true')
    }
    const data = await confluenceRequest(config, 'GET', '/search', 'search', {
      api: 'search',
      query: params,
    })
    return toSearchPageList(data, config, 'search')
  },
}
