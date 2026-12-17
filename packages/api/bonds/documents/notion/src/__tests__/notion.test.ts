/**
 * Tests for the Notion documents provider, against a mocked global `fetch`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  getPage as documentsGetPage,
  queryDatabase as documentsQueryDatabase,
  setProvider,
} from '@molecule/api-documents'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  documentsNotionSecretDefinitions,
  isRecord,
  NOTION_DEFAULT_BASE_URL,
  NOTION_TIMEOUT_MS,
  NOTION_VERSION,
  NotionApiError,
  plainText,
  provider,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const API_KEY = 'ntn_' + 'test_key_0123456789'
const BASE = 'https://api.notion.com/v1'
const PAGE_ID = '59833787-2cf9-4fdf-8782-e53db20768a5'
const PAGE_HEX = '598337872cf94fdf8782e53db20768a5'
const PARENT_ID = '1f2e3d4c-5b6a-4798-8a7b-6c5d4e3f2a1b'
const DB_ID = 'd9824bdc-8445-4327-be8b-5b47500af6ce'
const BLOCK_ID = 'c02fc1d3-db8b-45c5-a222-27595b15aea7'

/**
 * Builds a deterministic Notion id from a number.
 * @param n - The number.
 * @returns A dashed UUID.
 */
const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/**
 * Builds a rich text item as Notion returns it.
 * @param content - The text.
 * @param annotations - Formatting overrides.
 * @returns The rich text item.
 */
const textRun = (
  content: string,
  annotations: Record<string, unknown> = {},
): Record<string, unknown> => ({
  type: 'text',
  text: { content, link: null },
  annotations: { bold: false, italic: false, code: false, color: 'default', ...annotations },
  plain_text: content,
  href: null,
})

/**
 * Builds a page object as Notion returns it.
 * @param overrides - Fields to replace.
 * @returns The page object.
 */
const pageRaw = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  object: 'page',
  id: PAGE_ID,
  created_time: '2026-12-01T10:00:00.000Z',
  last_edited_time: '2026-12-02T10:00:00.000Z',
  archived: false,
  url: `https://www.notion.so/Weekly-report-${PAGE_HEX}`,
  parent: { type: 'page_id', page_id: PARENT_ID },
  properties: {
    title: { id: 'title', type: 'title', title: [textRun('Weekly '), textRun('report')] },
  },
  ...overrides,
})

/** The `DocumentPage` that {@link pageRaw} maps to. */
const page = {
  id: PAGE_ID,
  title: 'Weekly report',
  url: `https://www.notion.so/Weekly-report-${PAGE_HEX}`,
  parentId: PARENT_ID,
  archived: false,
  properties: {
    title: { id: 'title', type: 'title', title: [textRun('Weekly '), textRun('report')] },
  },
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
}

/**
 * Builds a block object as Notion returns it.
 * @param id - The block id.
 * @param type - The block type.
 * @param payload - The type-specific object.
 * @returns The block object.
 */
const blockRaw = (
  id: string,
  type: string,
  payload: Record<string, unknown>,
): Record<string, unknown> => ({
  object: 'block',
  id,
  parent: { type: 'page_id', page_id: PAGE_ID },
  created_time: '2026-12-03T10:00:00.000Z',
  last_edited_time: '2026-12-03T10:00:00.000Z',
  has_children: false,
  archived: false,
  type,
  [type]: payload,
})

/**
 * Builds a JSON `Response`.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/**
 * Builds Notion's list answer.
 * @param results - The items.
 * @param nextCursor - The next cursor, when more remain.
 * @returns The response.
 */
const listResponse = (results: unknown[], nextCursor?: string): Response =>
  jsonResponse(200, {
    object: 'list',
    results,
    next_cursor: nextCursor ?? null,
    has_more: nextCursor !== undefined,
  })

/**
 * Builds Notion's error answer.
 * @param status - HTTP status.
 * @param code - Notion's error code.
 * @param message - Notion's message.
 * @returns The response.
 */
const errorResponse = (status: number, code: string, message: string): Response =>
  jsonResponse(status, { object: 'error', status, code, message, request_id: 'req-1' })

/**
 * Reads one recorded fetch call.
 * @param index - Which call.
 * @returns Its URL, init and parsed JSON body.
 */
const callAt = (index: number): { url: string; init: RequestInit; body: unknown } => {
  const entry = mockFetch.mock.calls[index]
  if (!entry) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = entry
  const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
  return { url: String(input), init, body }
}

/**
 * Reads the block children sent with one recorded fetch call.
 * @param index - Which call.
 * @returns The `children` array of its JSON body (`[]` when it has none).
 */
const sentChildren = (index: number): unknown[] => {
  const { body } = callAt(index)
  return isRecord(body) && Array.isArray(body.children) ? body.children : []
}

/**
 * Answers every request by echoing the block children it sent back as
 * created blocks, numbering their ids in order.
 */
const echoAppends = (): void => {
  let next = 0
  mockFetch.mockImplementation(async (_input, init) => {
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    const children: unknown[] = isRecord(body) && Array.isArray(body.children) ? body.children : []
    return listResponse(
      children.map((child) => ({ ...(isRecord(child) ? child : {}), id: idOf(next++) })),
    )
  })
}

/**
 * Calls a function the way untyped JavaScript would, past its parameter types.
 * @param fn - The function.
 * @param args - The arguments, of any type.
 * @returns What the function returns.
 */
const callUntyped = (fn: (...args: never[]) => unknown, ...args: unknown[]): unknown =>
  Reflect.apply(fn, provider, args)

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('NOTION_API_KEY', API_KEY)
  vi.stubEnv('NOTION_BASE_URL', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('configuration', () => {
  it('registers its secrets with the runtime registry', () => {
    expect(documentsNotionSecretDefinitions.map((definition) => definition.key)).toEqual([
      'NOTION_API_KEY',
      'NOTION_BASE_URL',
    ])
    expect(getSecretDefinition('NOTION_API_KEY')?.required).toBe(true)
    expect(getSecretDefinition('NOTION_BASE_URL')?.required).toBe(false)
    expect(getSecretDefinition('NOTION_BASE_URL')?.default).toBe(NOTION_DEFAULT_BASE_URL)
  })

  it('throws a tagged 503 naming NOTION_API_KEY when it is missing or blank, before any request', async () => {
    for (const value of [undefined, '', '   ']) {
      vi.stubEnv('NOTION_API_KEY', value)
      const error: unknown = await provider.getPage(PAGE_ID).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('NOTION_API_KEY is not set')
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws a tagged 503 for a key with spaces, without echoing it', async () => {
    vi.stubEnv('NOTION_API_KEY', 'ntn_abc def')
    const error: unknown = await provider.search('x').catch((caught: unknown) => caught)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(error)).toContain('NOTION_API_KEY is invalid')
    expect(String(error)).not.toContain('ntn_abc')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads the key on every request, never at import time', async () => {
    vi.stubEnv('NOTION_API_KEY', 'ntn_rotated_key')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.getPage(PAGE_ID)
    expect(callAt(0).init.headers).toMatchObject({ Authorization: 'Bearer ntn_rotated_key' })
  })

  it('uses NOTION_BASE_URL as the whole base, without a trailing slash', async () => {
    vi.stubEnv('NOTION_BASE_URL', 'https://notion-proxy.example.com/v1/')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.getPage(PAGE_ID)
    expect(callAt(0).url).toBe(`https://notion-proxy.example.com/v1/pages/${PAGE_ID}`)
  })

  it('accepts http only for a loopback NOTION_BASE_URL', async () => {
    vi.stubEnv('NOTION_BASE_URL', 'http://localhost:4010/v1')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.getPage(PAGE_ID)
    expect(callAt(0).url).toBe(`http://localhost:4010/v1/pages/${PAGE_ID}`)
  })

  it('rejects an unusable NOTION_BASE_URL with a tagged 503', async () => {
    for (const value of [
      'http://notion-proxy.example.com/v1',
      'https://api.notion.com/v1?token=x',
      'https://api.notion.com/v1#x',
      'api.notion.com/v1',
    ]) {
      vi.stubEnv('NOTION_BASE_URL', value)
      const error: unknown = await provider.getPage(PAGE_ID).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('NOTION_BASE_URL is invalid')
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('requests', () => {
  it('sends the key, Notion-Version and JSON headers, refuses redirects and sets a timeout', async () => {
    mockFetch.mockResolvedValueOnce(listResponse([]))
    await provider.search('report')

    const { url, init } = callAt(0)
    expect(url).toBe(`${BASE}/search`)
    expect(url).not.toContain(API_KEY)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.headers).toEqual({
      Accept: 'application/json',
      Authorization: `Bearer ${API_KEY}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    })
    expect(NOTION_VERSION).toBe('2022-06-28')
  })

  it('sends no body and no Content-Type on a GET', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.getPage(PAGE_ID)

    const { init } = callAt(0)
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    expect(init.headers).not.toHaveProperty('Content-Type')
  })
})

describe('failures', () => {
  it('throws NotionApiError with status and code, untagged, and reports it', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(401, 'unauthorized', 'API token is invalid.'))

    const error: unknown = await provider.search('x').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NotionApiError)
    expect(error).toMatchObject({
      name: 'NotionApiError',
      status: 401,
      code: 'unauthorized',
      message: 'Notion API error 401 (unauthorized): API token is invalid.',
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'search',
      error: { name: 'NotionHttp401' },
      detail: 'unauthorized',
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(API_KEY)
  })

  it('reports a network failure, keeping the cause', async () => {
    const cause = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(cause)

    const error: unknown = await provider.search('x').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NotionApiError)
    expect(error).toMatchObject({
      message: 'Notion request failed before a response arrived',
      status: undefined,
      cause,
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'search',
      error: { name: 'NotionNetworkError' },
    })
  })

  it('reports a timeout', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

    await expect(provider.search('x')).rejects.toThrow(
      `Notion request timed out after ${NOTION_TIMEOUT_MS} ms`,
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'search',
      error: { name: 'NotionTimeout' },
    })
  })

  it('keeps the start of a non-JSON error body', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

    const error: unknown = await provider.search('x').catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      message: 'Notion API error 502',
      status: 502,
      code: undefined,
      body: '<html>Bad gateway</html>',
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'search',
      error: { name: 'NotionHttp502' },
    })
  })

  it('reports a 2xx body that is not a JSON object', async () => {
    mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))

    await expect(provider.search('x')).rejects.toThrow(
      'Notion returned a body that is not a JSON object',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'search',
      error: { name: 'NotionInvalidResponse' },
    })
  })

  it('reports a list without results', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { object: 'list' }))

    await expect(provider.getBlocks(PAGE_ID)).rejects.toThrow(
      'Notion returned something that is not a list',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'getBlocks',
      error: { name: 'NotionInvalidResponse' },
    })
  })
})

describe('getPage', () => {
  it('reads a page and maps every field', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))

    await expect(provider.getPage(PAGE_ID)).resolves.toEqual(page)
    expect(callAt(0).url).toBe(`${BASE}/pages/${PAGE_ID}`)
  })

  it('accepts the undashed id and the page URL, requesting the dashed id', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, pageRaw()))

    await provider.getPage(PAGE_HEX.toUpperCase())
    await provider.getPage(`https://www.notion.so/acme/Weekly-report-${PAGE_HEX}`)
    expect(callAt(0).url).toBe(`${BASE}/pages/${PAGE_ID}`)
    expect(callAt(1).url).toBe(`${BASE}/pages/${PAGE_ID}`)
  })

  it('takes the title from the title-type property, whatever its name, and the database parent', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        200,
        pageRaw({
          parent: { type: 'database_id', database_id: DB_ID },
          properties: {
            Status: { id: 'a1', type: 'status', status: { name: 'Done' } },
            Name: { id: 'title', type: 'title', title: [textRun('Fix Safari checkout')] },
          },
        }),
      ),
    )

    await expect(provider.getPage(PAGE_ID)).resolves.toMatchObject({
      title: 'Fix Safari checkout',
      parentId: DB_ID,
      properties: { Status: { id: 'a1', type: 'status', status: { name: 'Done' } } },
    })
  })

  it('leaves parentId unset at the workspace top level and reads in_trash as archived', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        200,
        pageRaw({
          parent: { type: 'workspace', workspace: true },
          archived: undefined,
          in_trash: true,
        }),
      ),
    )

    const result = await provider.getPage(PAGE_ID)
    expect(result).not.toHaveProperty('parentId')
    expect(result?.archived).toBe(true)
  })

  it("resolves null for Notion's object_not_found, without reporting a failure", async () => {
    mockFetch.mockResolvedValueOnce(
      errorResponse(404, 'object_not_found', `Could not find page with ID: ${PAGE_ID}.`),
    )

    await expect(provider.getPage(PAGE_ID)).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('resolves null for a string holding no Notion id, without a request', async () => {
    await expect(provider.getPage('weekly-report')).resolves.toBeNull()
    await expect(provider.getPage('')).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws for a 404 that is not Notion saying not found (a wrong base URL)', async () => {
    mockFetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }))

    await expect(provider.getPage(PAGE_ID)).rejects.toBeInstanceOf(NotionApiError)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'getPage',
      error: { name: 'NotionHttp404' },
    })
  })

  it('throws for any other refusal', async () => {
    mockFetch.mockResolvedValueOnce(
      errorResponse(400, 'validation_error', `Provided ID ${DB_ID} is a database, not a page.`),
    )

    await expect(provider.getPage(DB_ID)).rejects.toThrow(/is a database, not a page/)
  })

  it('throws a TypeError for a non-string id', async () => {
    await expect(callUntyped(provider.getPage, 42)).rejects.toThrow(TypeError)
  })

  it('reports a body that is not a page', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { object: 'list', results: [] }))

    await expect(provider.getPage(PAGE_ID)).rejects.toThrow(
      'Notion returned something that is not a page',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'getPage',
      error: { name: 'NotionInvalidResponse' },
    })
  })
})

describe('createPage', () => {
  it('creates a page under a page with its title and blocks', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))

    await expect(
      provider.createPage({
        parentId: PARENT_ID,
        title: 'Weekly report',
        blocks: [
          { type: 'heading_2', text: 'Summary' },
          { type: 'code', language: 'ts', text: 'const ok = true' },
          { type: 'divider' },
        ],
      }),
    ).resolves.toEqual(page)

    const { url, init, body } = callAt(0)
    expect(url).toBe(`${BASE}/pages`)
    expect(init.method).toBe('POST')
    expect(body).toEqual({
      parent: { page_id: PARENT_ID },
      properties: { title: { title: [{ type: 'text', text: { content: 'Weekly report' } }] } },
      children: [
        {
          object: 'block',
          type: 'heading_2',
          heading_2: { rich_text: [{ type: 'text', text: { content: 'Summary' } }] },
        },
        {
          object: 'block',
          type: 'code',
          code: {
            rich_text: [{ type: 'text', text: { content: 'const ok = true' } }],
            language: 'typescript',
          },
        },
        { object: 'block', type: 'divider', divider: {} },
      ],
    })
  })

  it('sends no children without blocks, and accepts the parent page URL', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))

    await provider.createPage({
      parentId: `https://www.notion.so/Reports-${PARENT_ID.replaceAll('-', '')}`,
      title: 'Empty',
    })
    expect(callAt(0).body).toEqual({
      parent: { page_id: PARENT_ID },
      properties: { title: { title: [{ type: 'text', text: { content: 'Empty' } }] } },
    })
  })

  it('creates a database row: properties pass through, title fills the title column by id', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, pageRaw({ parent: { type: 'database_id', database_id: DB_ID } })),
    )

    await provider.createPage({
      parentId: DB_ID,
      parentType: 'database',
      title: 'Fix Safari checkout',
      properties: {
        Name: { title: [{ text: { content: 'ignored: title wins' } }] },
        Status: { status: { name: 'In progress' } },
        Due: { date: { start: '2026-12-20' } },
      },
    })

    expect(callAt(0).body).toEqual({
      parent: { database_id: DB_ID },
      properties: {
        Status: { status: { name: 'In progress' } },
        Due: { date: { start: '2026-12-20' } },
        title: { title: [{ type: 'text', text: { content: 'Fix Safari checkout' } }] },
      },
    })
  })

  it('refuses non-title properties under a page parent, before any request', async () => {
    await expect(
      provider.createPage({
        parentId: PARENT_ID,
        title: 'x',
        properties: { Status: { status: { name: 'Done' } } },
      }),
    ).rejects.toThrow(/^properties apply only to a page in a database.*Got: Status\.$/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('sends 250 blocks as the page plus two appended batches, in order', async () => {
    const blocks = Array.from({ length: 250 }, (_, n) => ({ type: 'paragraph', text: `#${n}` }))
    echoAppends()
    mockFetch.mockImplementationOnce(async () => jsonResponse(200, pageRaw()))

    await provider.createPage({ parentId: PARENT_ID, title: 'Long', blocks })

    expect(mockFetch).toHaveBeenCalledTimes(3)
    const sent = [0, 1, 2].map((index) =>
      sentChildren(index).map((child) =>
        isRecord(child) && isRecord(child.paragraph)
          ? plainText(child.paragraph.rich_text)
          : undefined,
      ),
    )
    expect(sent.map((batch) => batch.length)).toEqual([100, 100, 50])
    expect(sent.flat()).toEqual(blocks.map((block) => block.text))
    expect(callAt(1).url).toBe(`${BASE}/blocks/${PAGE_ID}/children`)
    expect(callAt(1).init.method).toBe('PATCH')
  })

  it('checks every block before the first request', async () => {
    const blocks = [
      ...Array.from({ length: 150 }, () => ({ type: 'paragraph', text: 'ok' })),
      { type: 'to_do', text: 'needs raw' },
    ]

    await expect(provider.createPage({ parentId: PARENT_ID, title: 'x', blocks })).rejects.toThrow(
      /^blocks\[150\]: type 'to_do' is not built from text/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('splits a title longer than 2000 characters', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))

    await provider.createPage({ parentId: PARENT_ID, title: 't'.repeat(2500) })
    expect(callAt(0).body).toMatchObject({
      properties: {
        title: {
          title: [
            { type: 'text', text: { content: 't'.repeat(2000) } },
            { type: 'text', text: { content: 't'.repeat(500) } },
          ],
        },
      },
    })
  })

  it('refuses malformed params with a TypeError naming the field, before any request', async () => {
    await expect(provider.createPage({ parentId: 'Reports', title: 'x' })).rejects.toThrow(
      /^parentId must be a Notion id/,
    )
    await expect(
      callUntyped(provider.createPage, { parentId: PARENT_ID, parentType: 'block', title: 'x' }),
    ).rejects.toThrow("parentType must be 'page' or 'database'.")
    await expect(callUntyped(provider.createPage, { parentId: PARENT_ID })).rejects.toThrow(
      'title must be a string.',
    )
    await expect(
      callUntyped(provider.createPage, { parentId: PARENT_ID, title: 'x', properties: [] }),
    ).rejects.toThrow(/^properties must be an object/)
    await expect(
      callUntyped(provider.createPage, { parentId: PARENT_ID, title: 'x', blocks: {} }),
    ).rejects.toThrow('blocks must be an array of blocks.')
    await expect(callUntyped(provider.createPage, null)).rejects.toThrow(
      'createPage params must be an object.',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reports a rejected create', async () => {
    mockFetch.mockResolvedValueOnce(
      errorResponse(404, 'object_not_found', `Could not find page with ID: ${PARENT_ID}.`),
    )

    await expect(provider.createPage({ parentId: PARENT_ID, title: 'x' })).rejects.toMatchObject({
      status: 404,
      code: 'object_not_found',
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'createPage',
      error: { name: 'NotionHttp404' },
      detail: 'object_not_found',
    })
  })
})

describe('updatePage', () => {
  it('writes a new title through the title property id', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))

    await expect(provider.updatePage(PAGE_ID, { title: 'Final' })).resolves.toEqual(page)
    const { url, init, body } = callAt(0)
    expect(url).toBe(`${BASE}/pages/${PAGE_ID}`)
    expect(init.method).toBe('PATCH')
    expect(body).toEqual({
      properties: { title: { title: [{ type: 'text', text: { content: 'Final' } }] } },
    })
  })

  it('passes properties through unchanged when no title is given', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    const properties = { Name: { title: [{ text: { content: 'Raw title' } }] } }

    await provider.updatePage(PAGE_ID, { properties, archived: false })
    expect(callAt(0).body).toEqual({ properties, archived: false })
  })

  it('lets title win over a title value inside properties', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))

    await provider.updatePage(PAGE_ID, {
      title: 'Final',
      properties: {
        Name: { id: 'title', type: 'title', title: [textRun('Old')] },
        Status: { status: { name: 'Done' } },
      },
    })
    expect(callAt(0).body).toEqual({
      properties: {
        Status: { status: { name: 'Done' } },
        title: { title: [{ type: 'text', text: { content: 'Final' } }] },
      },
    })
  })

  it('throws for a missing page', async () => {
    mockFetch.mockResolvedValueOnce(
      errorResponse(404, 'object_not_found', `Could not find page with ID: ${PAGE_ID}.`),
    )

    await expect(provider.updatePage(PAGE_ID, { title: 'x' })).rejects.toMatchObject({
      status: 404,
      code: 'object_not_found',
    })
  })

  it('refuses malformed input before any request', async () => {
    await expect(provider.updatePage('Weekly report', { title: 'x' })).rejects.toThrow(
      /^id must be a Notion id/,
    )
    await expect(callUntyped(provider.updatePage, PAGE_ID, { title: 1 })).rejects.toThrow(
      'title must be a string.',
    )
    await expect(callUntyped(provider.updatePage, PAGE_ID, { archived: 'yes' })).rejects.toThrow(
      'archived must be true or false.',
    )
    await expect(callUntyped(provider.updatePage, PAGE_ID, undefined)).rejects.toThrow(
      'updatePage params must be an object.',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('archivePage', () => {
  it('archives the page', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw({ archived: true })))

    await expect(provider.archivePage(PAGE_HEX)).resolves.toBeUndefined()
    const { url, init, body } = callAt(0)
    expect(url).toBe(`${BASE}/pages/${PAGE_ID}`)
    expect(init.method).toBe('PATCH')
    expect(body).toEqual({ archived: true })
  })

  it('resolves, without reporting a failure, when the page was already archived', async () => {
    mockFetch
      .mockResolvedValueOnce(
        errorResponse(400, 'validation_error', "Can't edit block that is archived."),
      )
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ archived: true })))

    await expect(provider.archivePage(PAGE_ID)).resolves.toBeUndefined()
    expect(callAt(1).init.method).toBe('GET')
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws the original refusal when the page is not archived after all', async () => {
    mockFetch
      .mockResolvedValueOnce(errorResponse(400, 'validation_error', 'body failed validation.'))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ archived: false })))

    await expect(provider.archivePage(PAGE_ID)).rejects.toThrow(
      'Notion API error 400 (validation_error): body failed validation.',
    )
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'archivePage',
      error: { name: 'NotionHttp400' },
      detail: 'validation_error',
    })
  })

  it('throws for a missing page, without a second request', async () => {
    mockFetch.mockResolvedValueOnce(
      errorResponse(404, 'object_not_found', `Could not find page with ID: ${PAGE_ID}.`),
    )

    await expect(provider.archivePage(PAGE_ID)).rejects.toMatchObject({ status: 404 })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

describe('getBlocks', () => {
  it('reads blocks with their plain text, code language and the whole raw object', async () => {
    const paragraph = blockRaw(idOf(1), 'paragraph', {
      rich_text: [textRun('Signups are '), textRun('up 12%', { bold: true })],
      color: 'default',
    })
    const code = blockRaw(idOf(2), 'code', {
      rich_text: [textRun('const ok = true')],
      language: 'typescript',
      caption: [],
    })
    const divider = blockRaw(idOf(3), 'divider', {})
    const childPage = blockRaw(idOf(4), 'child_page', { title: 'Notes' })
    mockFetch.mockResolvedValueOnce(listResponse([paragraph, code, divider, childPage]))

    await expect(provider.getBlocks(PAGE_ID)).resolves.toEqual({
      blocks: [
        { id: idOf(1), type: 'paragraph', text: 'Signups are up 12%', raw: paragraph },
        {
          id: idOf(2),
          type: 'code',
          text: 'const ok = true',
          language: 'typescript',
          raw: code,
        },
        { id: idOf(3), type: 'divider', raw: divider },
        { id: idOf(4), type: 'child_page', text: 'Notes', raw: childPage },
      ],
    })
    const { url, init } = callAt(0)
    expect(url).toBe(`${BASE}/blocks/${PAGE_ID}/children`)
    expect(init.method).toBe('GET')
  })

  it('sends page_size (clamped to 100) and start_cursor, and returns nextCursor while has_more', async () => {
    mockFetch.mockResolvedValueOnce(listResponse([], 'cursor-2'))

    await expect(provider.getBlocks(BLOCK_ID, { limit: 500, cursor: 'cursor-1' })).resolves.toEqual(
      { blocks: [], nextCursor: 'cursor-2' },
    )
    expect(callAt(0).url).toBe(
      `${BASE}/blocks/${BLOCK_ID}/children?page_size=100&start_cursor=cursor-1`,
    )
  })

  it('omits paging and nextCursor when not given or on the last page', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, { object: 'list', results: [], next_cursor: 'stale', has_more: false }),
    )

    await expect(provider.getBlocks(PAGE_ID, { limit: 25 })).resolves.toEqual({ blocks: [] })
    expect(callAt(0).url).toBe(`${BASE}/blocks/${PAGE_ID}/children?page_size=25`)
  })

  it('refuses malformed paging before any request', async () => {
    await expect(provider.getBlocks(PAGE_ID, { limit: 0 })).rejects.toThrow(
      'limit must be a positive integer; got 0.',
    )
    await expect(provider.getBlocks(PAGE_ID, { limit: 1.5 })).rejects.toThrow(
      'limit must be a positive integer; got 1.5.',
    )
    await expect(provider.getBlocks(PAGE_ID, { cursor: '' })).rejects.toThrow(
      /^cursor must be the nextCursor of the previous page/,
    )
    await expect(callUntyped(provider.getBlocks, PAGE_ID, 'all')).rejects.toThrow(
      'getBlocks options must be an object.',
    )
    await expect(provider.getBlocks('notes', {})).rejects.toThrow(/^pageId must be a Notion id/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws for a missing page', async () => {
    mockFetch.mockResolvedValueOnce(
      errorResponse(404, 'object_not_found', `Could not find block with ID: ${PAGE_ID}.`),
    )

    await expect(provider.getBlocks(PAGE_ID)).rejects.toBeInstanceOf(NotionApiError)
  })
})

describe('appendBlocks', () => {
  it('appends blocks and returns the created blocks with their ids', async () => {
    echoAppends()

    const created = await provider.appendBlocks(PAGE_ID, [
      { type: 'paragraph', text: 'Update: shipped.' },
      { type: 'bulleted_list_item', text: 'Safari fixed' },
    ])

    expect(created).toEqual([
      {
        id: idOf(0),
        type: 'paragraph',
        text: 'Update: shipped.',
        raw: {
          object: 'block',
          id: idOf(0),
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', text: { content: 'Update: shipped.' } }] },
        },
      },
      {
        id: idOf(1),
        type: 'bulleted_list_item',
        text: 'Safari fixed',
        raw: {
          object: 'block',
          id: idOf(1),
          type: 'bulleted_list_item',
          bulleted_list_item: {
            rich_text: [{ type: 'text', text: { content: 'Safari fixed' } }],
          },
        },
      },
    ])
    const { url, init } = callAt(0)
    expect(url).toBe(`${BASE}/blocks/${PAGE_ID}/children`)
    expect(init.method).toBe('PATCH')
  })

  it('copies blocks read from one page to another unchanged', async () => {
    const callout = blockRaw(idOf(9), 'callout', {
      rich_text: [textRun('Heads up', { bold: true })],
      icon: { type: 'emoji', emoji: '💡' },
      color: 'yellow_background',
    })
    mockFetch.mockResolvedValueOnce(listResponse([callout]))
    const { blocks } = await provider.getBlocks(PAGE_ID)
    echoAppends()

    await provider.appendBlocks(PARENT_ID, blocks)
    expect(callAt(1).body).toEqual({
      children: [{ object: 'block', type: 'callout', callout: callout.callout }],
    })
  })

  it('sends long lists in batches of 100, in order', async () => {
    echoAppends()
    const blocks = Array.from({ length: 201 }, (_, n) => ({ type: 'quote', text: `q${n}` }))

    const created = await provider.appendBlocks(PAGE_ID, blocks)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(created.map((block) => block.text)).toEqual(blocks.map((block) => block.text))
  })

  it('sends nothing for an empty list', async () => {
    await expect(provider.appendBlocks(PAGE_ID, [])).resolves.toEqual([])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('checks every block before the first request', async () => {
    const blocks = [
      ...Array.from({ length: 120 }, () => ({ type: 'paragraph', text: 'ok' })),
      { type: 'divider', text: 'Part 2' },
    ]

    await expect(provider.appendBlocks(PAGE_ID, blocks)).rejects.toThrow(
      /^blocks\[120\]: a divider has no text/,
    )
    await expect(callUntyped(provider.appendBlocks, PAGE_ID, 'text')).rejects.toThrow(
      'blocks must be an array of blocks.',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('keeps earlier batches written when a later one is refused, and reports it', async () => {
    mockFetch
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(errorResponse(429, 'rate_limited', 'Rate limited.'))
    const blocks = Array.from({ length: 150 }, () => ({ type: 'paragraph', text: 'ok' }))

    await expect(provider.appendBlocks(PAGE_ID, blocks)).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
    })
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-notion',
      operation: 'appendBlocks',
      error: { name: 'NotionHttp429' },
      detail: 'rate_limited',
    })
  })
})

describe('search', () => {
  it('searches pages and maps pages and databases', async () => {
    const database = {
      object: 'database',
      id: DB_ID,
      title: [textRun('Tasks')],
      url: `https://www.notion.so/${DB_ID.replaceAll('-', '')}`,
      parent: { type: 'page_id', page_id: PARENT_ID },
      archived: false,
      properties: { Name: { id: 'title', type: 'title', title: {} } },
      created_time: '2026-11-01T10:00:00.000Z',
      last_edited_time: '2026-11-02T10:00:00.000Z',
    }
    mockFetch.mockResolvedValueOnce(listResponse([pageRaw(), database], 'cursor-2'))

    await expect(provider.search('report', { limit: 10, cursor: 'cursor-1' })).resolves.toEqual({
      items: [
        page,
        {
          id: DB_ID,
          title: 'Tasks',
          url: `https://www.notion.so/${DB_ID.replaceAll('-', '')}`,
          parentId: PARENT_ID,
          archived: false,
          properties: { Name: { id: 'title', type: 'title', title: {} } },
          createdAt: '2026-11-01T10:00:00.000Z',
          updatedAt: '2026-11-02T10:00:00.000Z',
        },
      ],
      nextCursor: 'cursor-2',
    })
    expect(callAt(0).body).toEqual({ query: 'report', page_size: 10, start_cursor: 'cursor-1' })
  })

  it('filters by object type and omits an empty query', async () => {
    mockFetch.mockResolvedValueOnce(listResponse([]))

    await provider.search('', { filter: 'database' })
    expect(callAt(0).body).toEqual({ filter: { property: 'object', value: 'database' } })
  })

  it('refuses a malformed query or filter before any request', async () => {
    await expect(callUntyped(provider.search, undefined)).rejects.toThrow(/^query must be a string/)
    await expect(callUntyped(provider.search, 'x', { filter: 'block' })).rejects.toThrow(
      "filter must be 'page' or 'database'.",
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('queryDatabase', () => {
  it('queries a database with the filter and sorts unchanged', async () => {
    mockFetch.mockResolvedValueOnce(listResponse([pageRaw()]))
    const filter = { property: 'Status', status: { equals: 'Done' } }
    const sorts = [{ timestamp: 'last_edited_time', direction: 'descending' }]

    await expect(
      provider.queryDatabase?.(DB_ID, { filter, sorts, limit: 50, cursor: 'cursor-1' }),
    ).resolves.toEqual({ items: [page] })
    const { url, init, body } = callAt(0)
    expect(url).toBe(`${BASE}/databases/${DB_ID}/query`)
    expect(init.method).toBe('POST')
    expect(body).toEqual({ filter, sorts, page_size: 50, start_cursor: 'cursor-1' })
  })

  it('sends an empty body with no options', async () => {
    mockFetch.mockResolvedValueOnce(listResponse([]))

    await provider.queryDatabase?.(DB_ID)
    expect(callAt(0).body).toEqual({})
  })

  it('refuses a malformed filter or sorts before any request', async () => {
    const query = provider.queryDatabase
    if (!query) throw new Error('queryDatabase is missing')
    await expect(callUntyped(query, DB_ID, { filter: [] })).rejects.toThrow(
      /^filter must be a Notion filter object/,
    )
    await expect(callUntyped(query, DB_ID, { sorts: { property: 'Due' } })).rejects.toThrow(
      /^sorts must be an array of Notion sort objects/,
    )
    await expect(callUntyped(query, DB_ID, { sorts: ['Due'] })).rejects.toThrow(
      /^sorts must be an array of Notion sort objects/,
    )
    await expect(callUntyped(query, 'Tasks')).rejects.toThrow(/^databaseId must be a Notion id/)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('bonded through @molecule/api-documents', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it('serves the core convenience functions', async () => {
    setProvider(provider)
    expect(provider.name).toBe('notion')
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(listResponse([pageRaw()]))

    await expect(documentsGetPage(PAGE_ID)).resolves.toEqual(page)
    await expect(documentsQueryDatabase(DB_ID)).resolves.toEqual({ items: [page] })
  })
})
