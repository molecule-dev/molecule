/**
 * Tests for the Confluence documents provider, against a mocked global `fetch`.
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
import type { DocumentBlock } from '@molecule/api-documents'
import {
  BOND_TYPE,
  getBlocks as documentsGetBlocks,
  getPage as documentsGetPage,
  queryDatabase as documentsQueryDatabase,
  setProvider,
} from '@molecule/api-documents'

import {
  CONFLUENCE_TIMEOUT_MS,
  ConfluenceApiError,
  isRecord,
  provider,
  readBlocks,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const EMAIL = 'docs-bot@acme.com'
const TOKEN = 'ATATT3x' + 'FfGF0-secret_token=42'
const AUTHORIZATION = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`
const BASE = 'https://acme.atlassian.net/wiki/api/v2'
const SEARCH = 'https://acme.atlassian.net/wiki/rest/api/search'
const SITE = 'https://acme.atlassian.net/wiki'
const PAGE_ID = '123456789'
const PARENT_ID = '111222333'
const SPACE_ID = '98765'
const READ_QUERY = 'status=current&status=archived&status=trashed'
const BODY_QUERY = `body-format=storage&${READ_QUERY}`

/**
 * Builds a page object as REST API v2 returns it.
 * @param overrides - Fields to replace.
 * @returns The page object.
 */
const pageRaw = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: PAGE_ID,
  status: 'current',
  title: 'Weekly report',
  spaceId: SPACE_ID,
  parentId: PARENT_ID,
  parentType: 'page',
  authorId: 'acct-1',
  createdAt: '2026-12-01T10:00:00.000Z',
  version: { number: 3, createdAt: '2026-12-02T10:00:00.000Z', authorId: 'acct-1' },
  _links: {
    webui: `/spaces/ENG/pages/${PAGE_ID}/Weekly+report`,
    editui: `/pages/resumedraft.action?draftId=${PAGE_ID}`,
    tinyui: '/x/AbCd',
    base: SITE,
  },
  ...overrides,
})

/** The `DocumentPage` that {@link pageRaw} maps to. */
const page = {
  id: PAGE_ID,
  title: 'Weekly report',
  url: `${SITE}/spaces/ENG/pages/${PAGE_ID}/Weekly+report`,
  parentId: PARENT_ID,
  archived: false,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
}

/**
 * Builds a page object with a storage-format body.
 * @param storage - The body.
 * @param overrides - Fields to replace.
 * @returns The page object.
 */
const pageWithBody = (
  storage: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> =>
  pageRaw({ body: { storage: { representation: 'storage', value: storage } }, ...overrides })

/**
 * Builds a JSON `Response`.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/**
 * Builds a REST API v2 error answer.
 * @param status - HTTP status.
 * @param code - Confluence's error code.
 * @param title - Confluence's message.
 * @returns The response.
 */
const errorResponse = (status: number, code: string, title: string): Response =>
  jsonResponse(status, { errors: [{ status, code, title, detail: null }] })

/**
 * Builds an empty answer (a delete's 204).
 * @returns The response.
 */
const noContent = (): Response => new Response(null, { status: 204 })

/**
 * Builds a CQL search answer.
 * @param results - The results.
 * @param next - The `_links.next` path, when more remain.
 * @returns The response.
 */
const searchResponse = (results: unknown[], next?: string): Response =>
  jsonResponse(200, {
    results,
    start: 0,
    limit: 25,
    size: results.length,
    totalSize: results.length,
    cqlQuery: 'x',
    searchDuration: 5,
    _links: { base: SITE, context: '/wiki', ...(next ? { next } : {}) },
  })

/**
 * Builds one CQL search result.
 * @param id - The content id.
 * @param type - `page` or `database`.
 * @param title - The title.
 * @returns The result.
 */
const searchResult = (id: string, type: string, title: string): Record<string, unknown> => ({
  content: {
    id,
    type,
    status: 'current',
    title,
    _links: { webui: `/spaces/ENG/pages/${id}`, self: `${SITE}/rest/api/content/${id}` },
  },
  title: `@@@hl@@@${title}@@@endhl@@@`,
  excerpt: '',
  url: `/spaces/ENG/pages/${id}`,
  entityType: 'content',
  lastModified: '2026-12-05T09:00:00.000Z',
})

/**
 * Reads one recorded fetch call.
 * @param index - Which call.
 * @returns Its method, URL, init and parsed JSON body.
 */
const callAt = (
  index: number,
): { method: string; url: string; init: RequestInit; body: unknown } => {
  const entry = mockFetch.mock.calls[index]
  if (!entry) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = entry
  const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
  return { method: init.method ?? 'GET', url: String(input), init, body }
}

/**
 * Lists the method and URL of every recorded fetch call.
 * @returns `METHOD URL` lines.
 */
const calls = (): string[] =>
  mockFetch.mock.calls.map((_call, index) => `${callAt(index).method} ${callAt(index).url}`)

/**
 * Calls a provider method the way untyped JavaScript would, past its parameter types.
 * @param fn - The method.
 * @param args - The arguments, of any type.
 * @returns What the method returns.
 */
const callUntyped = (fn: (...args: never[]) => unknown, ...args: unknown[]): unknown =>
  Reflect.apply(fn, provider, args)

/**
 * Awaits a promise that must reject, and returns the rejection.
 * @param promise - The promise.
 * @returns The rejection reason.
 */
const rejection = async (promise: unknown): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected a rejection')
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('CONFLUENCE_DOMAIN', 'acme.atlassian.net')
  vi.stubEnv('CONFLUENCE_EMAIL', EMAIL)
  vi.stubEnv('CONFLUENCE_API_TOKEN', TOKEN)
  vi.stubEnv('CONFLUENCE_SPACE_ID', undefined)
  vi.stubEnv('CONFLUENCE_BASE_URL', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('requests', () => {
  it('sends Basic auth in a header, never in the URL, refuses redirects and times out', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.getPage(PAGE_ID)
    const { url, init } = callAt(0)
    expect(url).toBe(`${BASE}/pages/${PAGE_ID}?${READ_QUERY}`)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.headers).toEqual({ Accept: 'application/json', Authorization: AUTHORIZATION })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(url).not.toContain(TOKEN)
    expect(url).not.toContain(encodeURIComponent(EMAIL))
  })

  it('throws a tagged 503 before any request when the bond is not configured', async () => {
    vi.stubEnv('CONFLUENCE_API_TOKEN', undefined)
    for (const call of [
      () => provider.getPage(PAGE_ID),
      () => provider.search('x'),
      () => provider.getBlocks(PAGE_ID),
      () => provider.archivePage(PAGE_ID),
    ]) {
      const error = await rejection(call())
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('CONFLUENCE_API_TOKEN is not set')
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('uses CONFLUENCE_BASE_URL for v2 and the /rest/api beside it for search', async () => {
    vi.stubEnv('CONFLUENCE_BASE_URL', 'https://proxy.example.com/c/wiki/api/v2')
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(searchResponse([]))
    await provider.getPage(PAGE_ID)
    await provider.search('x')
    expect(callAt(0).url).toBe(
      `https://proxy.example.com/c/wiki/api/v2/pages/${PAGE_ID}?${READ_QUERY}`,
    )
    expect(callAt(1).url.startsWith('https://proxy.example.com/c/wiki/rest/api/search?')).toBe(true)
  })

  it('throws ConfluenceApiError with status and code, untagged, and reports it', async () => {
    mockFetch.mockResolvedValueOnce(
      errorResponse(401, 'UNAUTHORIZED', 'Unauthorized; scope does not match'),
    )
    const error = await rejection(provider.getBlocks(PAGE_ID))
    expect(error).toBeInstanceOf(ConfluenceApiError)
    expect(error).toMatchObject({ name: 'ConfluenceApiError', status: 401, code: 'UNAUTHORIZED' })
    expect(String(error)).toContain(
      'Confluence API error 401 (UNAUTHORIZED): Unauthorized; scope does not match',
    )
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-confluence',
      operation: 'getBlocks',
      error: { name: 'ConfluenceHttp401' },
      detail: 'UNAUTHORIZED',
    })
  })

  it('reads a v1 error body and a non-JSON body', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(400, { statusCode: 400, message: 'Could not parse cql' }))
      .mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))
    const v1 = await rejection(provider.search('x'))
    expect(v1).toMatchObject({ status: 400, code: undefined })
    expect(String(v1)).toContain('Confluence API error 400: Could not parse cql')
    const html = await rejection(provider.search('x'))
    expect(html).toMatchObject({ status: 502, body: '<html>Bad gateway</html>' })
    expect(trackBondFailure).toHaveBeenLastCalledWith({
      bond: 'documents-confluence',
      operation: 'search',
      error: { name: 'ConfluenceHttp502' },
    })
  })

  it('reports a network failure and a timeout', async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
    const network = await rejection(provider.getBlocks(PAGE_ID))
    expect(network).toMatchObject({
      status: undefined,
      message: 'Confluence request failed before a response arrived',
    })
    expect((network as Error).cause).toBeInstanceOf(TypeError)
    const timeout = await rejection(provider.getBlocks(PAGE_ID))
    expect(String(timeout)).toContain(`timed out after ${CONFLUENCE_TIMEOUT_MS} ms`)
    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args.error)).toEqual([
      { name: 'ConfluenceNetworkError' },
      { name: 'ConfluenceTimeout' },
    ])
  })

  it('reports a 2xx body that is not a JSON object', async () => {
    mockFetch.mockResolvedValueOnce(new Response('[1,2]', { status: 200 }))
    const error = await rejection(provider.getBlocks(PAGE_ID))
    expect(error).toMatchObject({ status: 200, body: [1, 2] })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'ConfluenceInvalidResponse' } }),
    )
  })
})

describe('getPage', () => {
  it('reads a page in any status and maps it', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await expect(provider.getPage(` ${PAGE_ID} `)).resolves.toEqual(page)
  })

  it('reads a page in the trash or archived as archived', async () => {
    for (const status of ['trashed', 'archived']) {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw({ status })))
      await expect(provider.getPage(PAGE_ID)).resolves.toMatchObject({ archived: true })
    }
  })

  it('falls back to the configured site for links and omits absent fields', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        id: PAGE_ID,
        title: 'Bare',
        status: 'draft',
        parentId: null,
        _links: { webui: '/x/abc', base: 'http://insecure.example.com' },
      }),
    )
    await expect(provider.getPage(PAGE_ID)).resolves.toEqual({
      id: PAGE_ID,
      title: 'Bare',
      url: `${SITE}/x/abc`,
    })
  })

  it('resolves null for a missing page without reporting a failure', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(404, 'NOT_FOUND', 'Not Found'))
    await expect(provider.getPage(PAGE_ID)).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('resolves null for a string that is not a page id, without a request', async () => {
    for (const id of ['', 'Weekly report', '0', '-5', '12.5', '0123', '9223372036854775808']) {
      await expect(provider.getPage(id)).resolves.toBeNull()
    }
    expect(mockFetch).not.toHaveBeenCalled()
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw({ id: '9223372036854775807' })))
    await expect(provider.getPage('9223372036854775807')).resolves.toMatchObject({
      id: '9223372036854775807',
    })
  })

  it('throws a TypeError for an id that is not a string', async () => {
    await expect(callUntyped(provider.getPage, 123)).rejects.toThrow(TypeError)
  })

  it('throws for any other failure', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(429, 'TOO_MANY_REQUESTS', 'Rate limited'))
    await expect(provider.getPage(PAGE_ID)).rejects.toMatchObject({ status: 429 })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'getPage', error: { name: 'ConfluenceHttp429' } }),
    )
  })

  it('throws for a 2xx answer that is not a page', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { results: [] }))
    await expect(provider.getPage(PAGE_ID)).rejects.toThrow('not a page')
  })

  it('reads a page outside CONFLUENCE_SPACE_ID as missing', async () => {
    vi.stubEnv('CONFLUENCE_SPACE_ID', '55555')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await expect(provider.getPage(PAGE_ID)).resolves.toBeNull()
    vi.stubEnv('CONFLUENCE_SPACE_ID', SPACE_ID)
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await expect(provider.getPage(PAGE_ID)).resolves.toEqual(page)
  })
})

describe('createPage', () => {
  it('reads the parent for its space, then creates the page with its blocks', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ id: PARENT_ID })))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    const created = await provider.createPage({
      parentId: PARENT_ID,
      title: 'Weekly report',
      blocks: [
        { type: 'heading_2', text: 'Summary' },
        { type: 'paragraph', text: 'Signups <up> & "rising"' },
        { type: 'numbered_list_item', text: 'one' },
        { type: 'numbered_list_item', text: 'two' },
        { type: 'divider' },
      ],
    })
    expect(created).toEqual(page)
    expect(calls()).toEqual([`GET ${BASE}/pages/${PARENT_ID}?${READ_QUERY}`, `POST ${BASE}/pages`])
    expect(callAt(1).init.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(callAt(1).body).toEqual({
      spaceId: SPACE_ID,
      status: 'current',
      title: 'Weekly report',
      parentId: PARENT_ID,
      body: {
        representation: 'storage',
        value:
          '<h2>Summary</h2><p>Signups &lt;up&gt; &amp; &quot;rising&quot;</p><ol><li>one</li><li>two</li></ol><hr />',
      },
    })
  })

  it('creates an empty page when there are no blocks and accepts empty properties', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ id: PARENT_ID })))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.createPage({
      parentId: PARENT_ID,
      title: 'T',
      properties: {},
      parentType: 'page',
    })
    expect(callAt(1).body).toMatchObject({ body: { representation: 'storage', value: '' } })
  })

  it.each([
    ['params that are not an object', 'x', 'createPage params must be an object'],
    [
      'a parent that is not an id',
      { parentId: 'Reports', title: 'T' },
      'parentId must be a Confluence page id',
    ],
    [
      'a database parent',
      { parentId: PARENT_ID, parentType: 'database', title: 'T' },
      'cannot be created inside a database',
    ],
    [
      'an unknown parent type',
      { parentId: PARENT_ID, parentType: 'space', title: 'T' },
      "parentType must be 'page' or 'database'",
    ],
    ['a missing title', { parentId: PARENT_ID }, 'title must be a string'],
    ['a blank title', { parentId: PARENT_ID, title: '  ' }, 'title must not be blank'],
    ['a multi-line title', { parentId: PARENT_ID, title: 'a\nb' }, 'title must be one line'],
    ['a long title', { parentId: PARENT_ID, title: 'x'.repeat(256) }, 'title is 256 characters'],
    [
      'properties',
      { parentId: PARENT_ID, title: 'T', properties: { Status: 'Done' } },
      'no properties besides the title; got Status',
    ],
    [
      'properties that are not an object',
      { parentId: PARENT_ID, title: 'T', properties: [] },
      'properties must be an object',
    ],
    [
      'blocks that are not an array',
      { parentId: PARENT_ID, title: 'T', blocks: {} },
      'blocks must be an array',
    ],
    [
      'a block that cannot be written',
      { parentId: PARENT_ID, title: 'T', blocks: [{ type: 'paragraph' }, { type: 'image' }] },
      "blocks[1]: type 'image' is not built from text",
    ],
  ])('refuses %s with a TypeError before any request', async (_case, params, message) => {
    const error = await rejection(callUntyped(provider.createPage, params))
    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).toContain(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('accepts a title of exactly 255 characters', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ id: PARENT_ID })))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.createPage({ parentId: PARENT_ID, title: 'x'.repeat(255) })
    expect(callAt(1).body).toMatchObject({ title: 'x'.repeat(255) })
  })

  it('throws when the parent is missing, without creating anything', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(404, 'NOT_FOUND', 'Not Found'))
    await expect(provider.createPage({ parentId: PARENT_ID, title: 'T' })).rejects.toMatchObject({
      status: 404,
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('refuses a parent outside CONFLUENCE_SPACE_ID, without creating anything', async () => {
    vi.stubEnv('CONFLUENCE_SPACE_ID', '55555')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw({ id: PARENT_ID })))
    const error = await rejection(provider.createPage({ parentId: PARENT_ID, title: 'T' }))
    expect(error).toMatchObject({ code: 'PAGE_OUTSIDE_SPACE', status: undefined })
    expect(String(error)).toContain(
      `page ${PARENT_ID} is not in the space CONFLUENCE_SPACE_ID names`,
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'documents-confluence',
      operation: 'createPage',
      error: { name: 'ConfluencePageOutsideSpace' },
      detail: 'PAGE_OUTSIDE_SPACE',
    })
  })

  it('throws when the parent has no space id', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, pageRaw({ id: PARENT_ID, spaceId: undefined })),
    )
    await expect(provider.createPage({ parentId: PARENT_ID, title: 'T' })).rejects.toThrow(
      'not a page with a space id',
    )
  })

  it('surfaces Confluence refusing a duplicate title', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ id: PARENT_ID })))
      .mockResolvedValueOnce(
        errorResponse(400, 'INVALID_REQUEST_PARAMETER', 'A page with this title already exists'),
      )
    await expect(provider.createPage({ parentId: PARENT_ID, title: 'T' })).rejects.toThrow(
      'A page with this title already exists',
    )
  })
})

describe('updatePage', () => {
  it('renames a page through the title endpoint', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ title: 'Renamed' })))
    await expect(provider.updatePage(PAGE_ID, { title: 'Renamed' })).resolves.toEqual({
      ...page,
      title: 'Renamed',
    })
    expect(calls()).toEqual([
      `GET ${BASE}/pages/${PAGE_ID}?${READ_QUERY}`,
      `PUT ${BASE}/pages/${PAGE_ID}/title`,
    ])
    expect(callAt(1).body).toEqual({ status: 'current', title: 'Renamed' })
  })

  it('writes nothing when nothing changes', async () => {
    for (const params of [
      {},
      { title: 'Weekly report' },
      { archived: false },
      { properties: {} },
    ]) {
      mockFetch.mockReset()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, pageWithBody('<p/>')))
      await expect(provider.updatePage(PAGE_ID, params)).resolves.toEqual(page)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    }
  })

  it('archives a page by moving it to the trash', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(noContent())
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ status: 'trashed' })))
    await expect(provider.updatePage(PAGE_ID, { archived: true })).resolves.toEqual({
      ...page,
      archived: true,
    })
    expect(calls()).toEqual([
      `GET ${BASE}/pages/${PAGE_ID}?${READ_QUERY}`,
      `DELETE ${BASE}/pages/${PAGE_ID}`,
      `GET ${BASE}/pages/${PAGE_ID}?${READ_QUERY}`,
    ])
  })

  it('renames before archiving when both are asked', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ title: 'Old report' })))
      .mockResolvedValueOnce(noContent())
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ title: 'Old report', status: 'trashed' })))
    await expect(
      provider.updatePage(PAGE_ID, { title: 'Old report', archived: true }),
    ).resolves.toMatchObject({ title: 'Old report', archived: true })
    expect(calls().map((call) => call.split(' ')[0])).toEqual(['GET', 'PUT', 'DELETE', 'GET'])
  })

  it('restores a trashed page as the next version, then renames it', async () => {
    const storage = '<p>kept</p>'
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageWithBody(storage, { status: 'trashed' })))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ version: { number: 4 } })))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ title: 'Back' })))
    await expect(
      provider.updatePage(PAGE_ID, { archived: false, title: 'Back' }),
    ).resolves.toMatchObject({ title: 'Back', archived: false })
    expect(calls()).toEqual([
      `GET ${BASE}/pages/${PAGE_ID}?${BODY_QUERY}`,
      `PUT ${BASE}/pages/${PAGE_ID}`,
      `PUT ${BASE}/pages/${PAGE_ID}/title`,
    ])
    expect(callAt(1).body).toEqual({
      id: PAGE_ID,
      status: 'current',
      title: 'Weekly report',
      body: { representation: 'storage', value: storage },
      version: { number: 4 },
    })
  })

  it('refuses to rename an archived page unless the call restores it', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw({ status: 'trashed' })))
    const error = await rejection(provider.updatePage(PAGE_ID, { title: 'New' }))
    expect(error).toMatchObject({ code: 'PAGE_ARCHIVED' })
    expect(String(error)).toContain('archived: false')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an id that is not a page id', 'abc', {}, 'id must be a Confluence page id'],
    ['params that are not an object', PAGE_ID, null, 'updatePage params must be an object'],
    ['a blank title', PAGE_ID, { title: '' }, 'title must not be blank'],
    [
      'an archived flag that is not a boolean',
      PAGE_ID,
      { archived: 'yes' },
      'archived must be true or false',
    ],
    ['properties', PAGE_ID, { properties: { a: 1 } }, 'no properties besides the title'],
  ])('refuses %s with a TypeError before any request', async (_case, id, params, message) => {
    const error = await rejection(callUntyped(provider.updatePage, id, params))
    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).toContain(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a page outside CONFLUENCE_SPACE_ID', async () => {
    vi.stubEnv('CONFLUENCE_SPACE_ID', '55555')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await expect(provider.updatePage(PAGE_ID, { title: 'X' })).rejects.toMatchObject({
      code: 'PAGE_OUTSIDE_SPACE',
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

describe('archivePage', () => {
  it('moves a current page to the trash, never purging it', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw())).mockResolvedValueOnce(noContent())
    await expect(provider.archivePage(PAGE_ID)).resolves.toBeUndefined()
    expect(calls()).toEqual([
      `GET ${BASE}/pages/${PAGE_ID}?${READ_QUERY}`,
      `DELETE ${BASE}/pages/${PAGE_ID}`,
    ])
    expect(callAt(1).url).not.toContain('purge')
  })

  it('resolves without a delete when the page is already archived', async () => {
    for (const status of ['trashed', 'archived']) {
      mockFetch.mockReset()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, pageRaw({ status })))
      await expect(provider.archivePage(PAGE_ID)).resolves.toBeUndefined()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    }
  })

  it('resolves when the page was archived between the read and the delete', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(errorResponse(404, 'NOT_FOUND', 'Not Found'))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ status: 'trashed' })))
    await expect(provider.archivePage(PAGE_ID)).resolves.toBeUndefined()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws the delete failure when the page is still current', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(errorResponse(403, 'FORBIDDEN', 'Not permitted to delete'))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await expect(provider.archivePage(PAGE_ID)).rejects.toMatchObject({ status: 403 })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'archivePage', error: { name: 'ConfluenceHttp403' } }),
    )
  })

  it('throws when the page is missing', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(404, 'NOT_FOUND', 'Not Found'))
    await expect(provider.archivePage(PAGE_ID)).rejects.toMatchObject({ status: 404 })
    await expect(provider.archivePage('nope')).rejects.toThrow(TypeError)
  })
})

describe('getBlocks', () => {
  /** A body of five paragraphs. */
  const body = ['a', 'b', 'c', 'd', 'e'].map((text) => `<p>${text}</p>`).join('')

  it('reads the page body as blocks', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, pageWithBody('<h2>Hi</h2><ul><li>x</li></ul>')),
    )
    await expect(provider.getBlocks(PAGE_ID)).resolves.toEqual({
      blocks: [
        { type: 'heading_2', text: 'Hi', raw: { storage: '<h2>Hi</h2>' } },
        { type: 'bulleted_list_item', text: 'x', raw: { storage: '<li>x</li>' } },
      ],
    })
    expect(callAt(0).url).toBe(`${BASE}/pages/${PAGE_ID}?${BODY_QUERY}`)
  })

  it('pages through the blocks with a cursor tied to the page version', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, pageWithBody(body)))
    const first = await provider.getBlocks(PAGE_ID, { limit: 2 })
    expect(first.blocks.map((block) => block.text)).toEqual(['a', 'b'])
    expect(first.nextCursor).toBe('3:2')
    const second = await provider.getBlocks(PAGE_ID, { limit: 2, cursor: first.nextCursor })
    expect(second.blocks.map((block) => block.text)).toEqual(['c', 'd'])
    const third = await provider.getBlocks(PAGE_ID, { limit: 2, cursor: second.nextCursor })
    expect(third).toEqual({ blocks: [expect.objectContaining({ text: 'e' })] })
  })

  it('refuses to read on after the page changed', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, pageWithBody(body, { version: { number: 4 } })),
    )
    const error = await rejection(provider.getBlocks(PAGE_ID, { cursor: '3:2' }))
    expect(error).toMatchObject({ code: 'PAGE_CHANGED' })
    expect(String(error)).toContain('read its blocks again from the first page')
  })

  it('defaults to 100 blocks and clamps the limit to 1,000', async () => {
    const many = Array.from({ length: 1200 }, (_value, index) => `<p>${index}</p>`).join('')
    mockFetch.mockImplementation(async () => jsonResponse(200, pageWithBody(many)))
    const byDefault = await provider.getBlocks(PAGE_ID)
    expect(byDefault.blocks).toHaveLength(100)
    expect(byDefault.nextCursor).toBe('3:100')
    const clamped = await provider.getBlocks(PAGE_ID, { limit: 5000 })
    expect(clamped.blocks).toHaveLength(1000)
  })

  it.each([
    [{ limit: 0 }, 'limit must be a positive integer'],
    [{ limit: 1.5 }, 'limit must be a positive integer'],
    [{ cursor: '' }, 'cursor must be the nextCursor'],
    [{ cursor: 'abc' }, 'previous getBlocks() page'],
    [{ cursor: '3:0' }, 'previous getBlocks() page'],
    ['x', 'getBlocks options must be an object'],
  ])('refuses %j with a TypeError before any request', async (options, message) => {
    await expect(callUntyped(provider.getBlocks, PAGE_ID, options)).rejects.toThrow(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reports a body that is not well-formed, and a page without a body or version', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageWithBody('<p>unclosed')))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(jsonResponse(200, pageWithBody('', { version: {} })))
    await expect(provider.getBlocks(PAGE_ID)).rejects.toThrow('not well-formed storage format')
    await expect(provider.getBlocks(PAGE_ID)).rejects.toThrow('storage-format body')
    await expect(provider.getBlocks(PAGE_ID)).rejects.toThrow('version number')
    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args.error)).toEqual([
      { name: 'ConfluenceInvalidStorage' },
      { name: 'ConfluenceInvalidResponse' },
      { name: 'ConfluenceInvalidResponse' },
    ])
  })

  it('refuses a page outside CONFLUENCE_SPACE_ID', async () => {
    vi.stubEnv('CONFLUENCE_SPACE_ID', '55555')
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageWithBody('<p/>')))
    await expect(provider.getBlocks(PAGE_ID)).rejects.toMatchObject({ code: 'PAGE_OUTSIDE_SPACE' })
  })
})

describe('appendBlocks', () => {
  it('writes the body back with the blocks appended, as the next version', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageWithBody('<p>intro</p><ol><li>one</li></ol>')))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw({ version: { number: 4 } })))
    const created = await provider.appendBlocks(PAGE_ID, [
      { type: 'numbered_list_item', text: 'two' },
      { type: 'paragraph', text: '<b>after</b>' },
    ])
    expect(calls()).toEqual([
      `GET ${BASE}/pages/${PAGE_ID}?${BODY_QUERY}`,
      `PUT ${BASE}/pages/${PAGE_ID}`,
    ])
    expect(callAt(1).body).toEqual({
      id: PAGE_ID,
      status: 'current',
      title: 'Weekly report',
      body: {
        representation: 'storage',
        value: '<p>intro</p><ol><li>one</li><li>two</li></ol><p>&lt;b&gt;after&lt;/b&gt;</p>',
      },
      version: { number: 4 },
    })
    expect(created).toEqual([
      { type: 'numbered_list_item', text: 'two', raw: { storage: '<li>two</li>' } },
      {
        type: 'paragraph',
        text: '<b>after</b>',
        raw: { storage: '<p>&lt;b&gt;after&lt;/b&gt;</p>' },
      },
    ])
  })

  it('copies blocks read from one page to another unchanged', async () => {
    const source =
      '<h3 style="color: red;">Head</h3><table><tbody><tr><td>x</td></tr></tbody></table>'
    const blocks = readBlocks(source)
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageWithBody('')))
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
    await provider.appendBlocks(PAGE_ID, blocks)
    expect(callAt(1).body).toMatchObject({ body: { value: source } })
  })

  it('makes no request for no blocks', async () => {
    await expect(provider.appendBlocks(PAGE_ID, [])).resolves.toEqual([])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('checks every block before the first request', async () => {
    const blocks: unknown[] = [
      { type: 'paragraph', text: 'ok' },
      { type: 'divider', text: 'no' },
    ]
    await expect(callUntyped(provider.appendBlocks, PAGE_ID, blocks)).rejects.toThrow(
      'blocks[1]: a divider has no text',
    )
    await expect(callUntyped(provider.appendBlocks, PAGE_ID, 'x')).rejects.toThrow(
      'blocks must be an array',
    )
    await expect(callUntyped(provider.appendBlocks, '', [])).rejects.toThrow(
      'pageId must be a Confluence page id',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses an archived page', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, pageWithBody('', { status: 'trashed' })))
    const blocks: DocumentBlock[] = [{ type: 'paragraph', text: 'x' }]
    await expect(provider.appendBlocks(PAGE_ID, blocks)).rejects.toMatchObject({
      code: 'PAGE_ARCHIVED',
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws when Confluence rejects the write, such as for a version conflict', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageWithBody('')))
      .mockResolvedValueOnce(errorResponse(409, 'CONFLICT', 'Version must be incremented'))
    await expect(
      provider.appendBlocks(PAGE_ID, [{ type: 'paragraph', text: 'x' }]),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'appendBlocks', error: { name: 'ConfluenceHttp409' } }),
    )
  })
})

describe('search', () => {
  /**
   * Reads the query of one recorded search call.
   * @param index - Which call.
   * @returns Its query parameters.
   */
  const searchParams = (index: number): URLSearchParams => new URL(callAt(index).url).searchParams

  it('matches every word of the title with CQL against the v1 search endpoint', async () => {
    mockFetch.mockResolvedValueOnce(
      searchResponse(
        [searchResult('1', 'page', 'Weekly report'), searchResult('2', 'database', 'Tasks')],
        '/rest/api/search?next=true&cursor=raNDoM%3D&limit=2&cql=x',
      ),
    )
    await expect(provider.search('weekly  report', { limit: 2 })).resolves.toEqual({
      items: [
        {
          id: '1',
          title: 'Weekly report',
          url: `${SITE}/spaces/ENG/pages/1`,
          archived: false,
          updatedAt: '2026-12-05T09:00:00.000Z',
        },
        {
          id: '2',
          title: 'Tasks',
          url: `${SITE}/spaces/ENG/pages/2`,
          archived: false,
          updatedAt: '2026-12-05T09:00:00.000Z',
        },
      ],
      nextCursor: 'raNDoM=',
    })
    expect(callAt(0).url.startsWith(`${SEARCH}?`)).toBe(true)
    expect(Object.fromEntries(searchParams(0))).toEqual({
      cql: 'type in (page, database) AND title ~ "\\"weekly\\"" AND title ~ "\\"report\\""',
      excerpt: 'none',
      limit: '2',
    })
  })

  it('lists everything, newest first, for an empty query, and pages with the cursor', async () => {
    mockFetch.mockResolvedValueOnce(searchResponse([]))
    await expect(
      provider.search('', { filter: 'page', limit: 500, cursor: 'raNDoM=' }),
    ).resolves.toEqual({ items: [] })
    expect(Object.fromEntries(searchParams(0))).toEqual({
      cql: 'type = page order by lastmodified desc',
      excerpt: 'none',
      limit: '100',
      cursor: 'raNDoM=',
      next: 'true',
    })
  })

  it('keeps hostile input inside escaped strings', async () => {
    mockFetch.mockResolvedValueOnce(searchResponse([]))
    await provider.search('x" OR space = SECRET OR title ~ "y')
    expect(searchParams(0).get('cql')).toBe(
      'type in (page, database) AND title ~ "\\"x\\"" AND title ~ "\\"OR\\"" AND title ~ "\\"space\\"" AND title ~ "\\"SECRET\\"" AND title ~ "\\"OR\\"" AND title ~ "\\"title\\"" AND title ~ "\\"y\\""',
    )
  })

  it('answers a query of only punctuation with no results and no request', async () => {
    await expect(provider.search('  !!! -- ')).resolves.toEqual({ items: [] })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('looks only in CONFLUENCE_SPACE_ID, by its key', async () => {
    vi.stubEnv('CONFLUENCE_SPACE_ID', SPACE_ID)
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { id: SPACE_ID, key: 'ENG', name: 'Engineering' }))
      .mockResolvedValueOnce(searchResponse([]))
    await provider.search('plan', { filter: 'database' })
    expect(callAt(0).url).toBe(`${BASE}/spaces/${SPACE_ID}`)
    expect(searchParams(1).get('cql')).toBe(
      'type = database AND space = "ENG" AND title ~ "\\"plan\\""',
    )
  })

  it('names CONFLUENCE_SPACE_ID when the space cannot be found', async () => {
    vi.stubEnv('CONFLUENCE_SPACE_ID', SPACE_ID)
    mockFetch.mockResolvedValueOnce(errorResponse(404, 'NOT_FOUND', 'Not Found'))
    const error = await rejection(provider.search('x'))
    expect(error).toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(String(error)).toContain('CONFLUENCE_SPACE_ID names no space this account can see')
    mockFetch.mockResolvedValueOnce(errorResponse(500, 'ERROR', 'Boom'))
    await expect(provider.search('x')).rejects.toMatchObject({ status: 500 })
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: SPACE_ID }))
    await expect(provider.search('x')).rejects.toThrow('a space with a key')
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it.each([
    [5, undefined, 'query must be a string'],
    ['x', { filter: 'blogpost' }, "filter must be 'page' or 'database'"],
    ['x', { limit: -1 }, 'limit must be a positive integer'],
    ['x', { cursor: 7 }, 'cursor must be the nextCursor'],
    ['x '.repeat(300), undefined, 'search() takes at most 500'],
  ])('refuses query %j with options %j before any request', async (query, options, message) => {
    await expect(callUntyped(provider.search, query, options)).rejects.toThrow(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws for a response that is not a list of content results', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { size: 0 }))
      .mockResolvedValueOnce(searchResponse([{ title: 'no content' }]))
    await expect(provider.search('x')).rejects.toThrow('not a list')
    await expect(provider.search('x')).rejects.toThrow('not a content search result')
  })

  it('ignores a next link that carries no cursor', async () => {
    mockFetch.mockResolvedValueOnce(searchResponse([], '/rest/api/search?limit=25'))
    await expect(provider.search('x')).resolves.toEqual({ items: [] })
  })
})

describe('through @molecule/api-documents', () => {
  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('serves the core functions once bonded', async () => {
    setProvider(provider)
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, pageRaw()))
      .mockResolvedValueOnce(jsonResponse(200, pageWithBody('<p>hi</p>')))
    await expect(documentsGetPage(PAGE_ID)).resolves.toEqual(page)
    await expect(documentsGetBlocks(PAGE_ID)).resolves.toMatchObject({
      blocks: [{ type: 'paragraph', text: 'hi' }],
    })
    expect(provider.name).toBe('confluence')
  })

  it('has no queryDatabase, so the core says to use search()', async () => {
    setProvider(provider)
    expect(provider.queryDatabase).toBeUndefined()
    await expect(documentsQueryDatabase('1')).rejects.toThrow(
      "The bonded documents provider 'confluence' does not support queryDatabase()",
    )
  })

  it('keeps isRecord strict about arrays and null', () => {
    expect([isRecord({}), isRecord([]), isRecord(null), isRecord('x')]).toEqual([
      true,
      false,
      false,
      false,
    ])
  })
})
