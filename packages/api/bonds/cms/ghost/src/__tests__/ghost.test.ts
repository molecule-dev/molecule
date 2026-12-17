/**
 * Tests for the Ghost CMS provider.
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
  getEntry as cmsGetEntry,
  getEntryBySlug as cmsGetEntryBySlug,
  listEntries as cmsListEntries,
  setProvider,
} from '@molecule/api-cms'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  cmsGhostSecretDefinitions,
  createProvider,
  GHOST_ACCEPT_VERSION,
  GHOST_TIMEOUT_MS,
  GhostApiError,
  provider,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const KEY = '0123456789abcdef0123456789'
const SITE = 'https://example.ghost.io'
const API = `${SITE}/ghost/api/content`

const postRaw = {
  id: '5ddc9141c35e7700383b2937',
  uuid: 'a5aa9bd8-ea31-415c-b452-3040dae1e730',
  title: 'Welcome',
  slug: 'welcome',
  html: '<p>Welcome, it is great to have you here.</p>',
  feature_image: 'https://static.ghost.org/v3.0.0/images/welcome-to-ghost.png',
  featured: false,
  visibility: 'public',
  created_at: '2019-11-26T02:43:13.000+00:00',
  updated_at: '2019-11-26T02:44:17.000+00:00',
  published_at: '2019-11-26T02:44:17.000+00:00',
  url: 'https://example.ghost.io/welcome/',
  tags: [{ id: '59799bbd6ebb2f00243a33db', name: 'Getting Started', slug: 'getting-started' }],
  authors: [{ id: '5951f5fca366002ebd5dbef7', name: 'Ghost', slug: 'ghost' }],
}

const tagRaw = {
  id: '5ddc9063c35e7700383b27e0',
  name: 'Getting Started',
  slug: 'getting-started',
  description: null,
  visibility: 'public',
  url: 'https://example.ghost.io/tag/getting-started/',
  count: { posts: 7 },
}

const authorRaw = {
  id: '5ddc9b9510d8970038255d02',
  name: 'Cameron Almeida',
  slug: 'cameron',
  profile_image: 'https://example.ghost.io/content/images/cameron.jpg',
  url: 'https://example.ghost.io/author/cameron/',
  count: { posts: 3 },
}

/**
 * Builds a JSON `Response`.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/**
 * Builds Ghost's 200 browse answer. `meta.pagination.limit` (the applied page
 * size, which list reads check) is present only when a test sets it.
 * @param resource - The resource key (`posts`, `pages`, …).
 * @param items - The items.
 * @param pagination - Pagination overrides.
 * @returns The response.
 */
const browseResponse = (
  resource: string,
  items: unknown[],
  pagination: Record<string, unknown> = {},
): Response =>
  jsonResponse(200, {
    [resource]: items,
    meta: {
      pagination: {
        page: 1,
        pages: 1,
        total: items.length,
        next: null,
        prev: null,
        ...pagination,
      },
    },
  })

/**
 * Builds a Ghost error answer.
 * @param status - HTTP status.
 * @param error - The first error object.
 * @returns The response.
 */
const errorResponse = (status: number, error: Record<string, unknown>): Response =>
  jsonResponse(status, { errors: [error] })

/**
 * Decodes one request the client made.
 * @param index - Which fetch call (0-based).
 * @returns The path URL, query parameters, init and headers.
 */
const requestAt = (
  index: number,
): { path: string; params: URLSearchParams; init: RequestInit; headers: Headers } => {
  const [input, init] = mockFetch.mock.calls[index] ?? []
  if (!init) throw new Error(`fetch call ${index} was made without init`)
  const url = new URL(String(input))
  return {
    path: `${url.origin}${url.pathname}`,
    params: url.searchParams,
    init,
    headers: new Headers(init.headers),
  }
}

/**
 * Runs a call that must reject and returns what it threw.
 * @param run - The call expected to reject.
 * @returns The rejection value.
 */
const rejectionOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}

/**
 * Builds `count` posts with ascending IDs, for paging tests.
 * @param from - The first index.
 * @param count - How many.
 * @returns The posts.
 */
const posts = (from: number, count: number): Record<string, unknown>[] =>
  Array.from({ length: count }, (_value, index) => ({
    id: `p${String(from + index).padStart(5, '0')}`,
    slug: `post-${from + index}`,
    title: `Post ${from + index}`,
  }))

describe('@molecule/api-cms-ghost', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.GHOST_URL = SITE
    process.env.GHOST_CONTENT_API_KEY = KEY
    delete process.env.GHOST_BASE_URL
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    process.env = originalEnv
    vi.unstubAllGlobals()
  })

  describe('configuration', () => {
    it.each(['GHOST_URL', 'GHOST_CONTENT_API_KEY'])(
      'throws a tagged 503 naming %s when it is missing, without a request',
      async (key) => {
        delete process.env[key]

        const error = await rejectionOf(() => provider.getEntry('x', { contentType: 'posts' }))

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toMatch(new RegExp(`${key} is not set`))
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('treats a blank value as missing', async () => {
      process.env.GHOST_URL = '   '

      await expect(provider.getEntry('x', { contentType: 'posts' })).rejects.toThrow(
        /GHOST_URL is not set/,
      )
    })

    it.each([
      ['not a url', /an absolute URL/],
      ['http://blog.example.com', /an https:\/\/ URL/],
      ['ftp://blog.example.com', /an https:\/\/ URL/],
      ['https://' + 'user:pass' + '@blog.example.com', /without a user name or password/],
      ['https://blog.example.com/?x=1', /without a query string or fragment/],
      ['https://blog.example.com/#x', /without a query string or fragment/],
      ['https://blog.example.com/ghost/api/content', /without \/ghost\/api\/content/],
      ['https://blog.example.com/ghost/api/content/', /without \/ghost\/api\/content/],
      ['https://blog.example.com/ghost/api', /without \/ghost\/api\/content/],
    ])('rejects GHOST_URL %s without a request', async (value, expected) => {
      process.env.GHOST_URL = value

      const error = await rejectionOf(() => provider.getEntry('x', { contentType: 'posts' }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/GHOST_URL is invalid/)
      expect(String(error)).toMatch(expected)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an Admin API key with a message that names the Content API key, without echoing it', async () => {
      const adminKey = `${'a'.repeat(24)}:${'b'.repeat(64)}`
      process.env.GHOST_CONTENT_API_KEY = adminKey

      const error = await rejectionOf(() => provider.getEntry('x', { contentType: 'posts' }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/GHOST_CONTENT_API_KEY is invalid/)
      expect(String(error)).toMatch(/not the Admin API key/)
      expect(String(error)).not.toContain('aaaa')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['too short', '0123456789abcdef'],
      ['upper case', '0123456789ABCDEF0123456789'],
      ['header injection', '0123456789abcdef01234567\r\nX: 1'],
    ])('rejects a malformed key (%s) without echoing it', async (_label, key) => {
      process.env.GHOST_CONTENT_API_KEY = key

      const error = await rejectionOf(() => provider.getEntry('x', { contentType: 'posts' }))

      expect(String(error)).toMatch(/GHOST_CONTENT_API_KEY is invalid/)
      expect(String(error)).not.toContain('0123456789')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('keeps a subdirectory install path and drops a trailing slash', async () => {
      process.env.GHOST_URL = 'https://example.com/blog/'
      mockFetch.mockResolvedValueOnce(browseResponse('posts', []))

      await provider.getEntry('x', { contentType: 'posts' })

      expect(requestAt(0).path).toBe('https://example.com/blog/ghost/api/content/posts/')
    })

    it('reads the environment on each call, not at import time', async () => {
      delete process.env.GHOST_URL
      await expect(provider.getEntry('x', { contentType: 'posts' })).rejects.toThrow(/GHOST_URL/)

      process.env.GHOST_URL = 'https://late.example.com'
      mockFetch.mockResolvedValueOnce(browseResponse('posts', []))
      await provider.getEntry('x', { contentType: 'posts' })

      expect(requestAt(0).path).toBe('https://late.example.com/ghost/api/content/posts/')
    })

    it('sends requests to GHOST_BASE_URL, trimming a trailing slash', async () => {
      process.env.GHOST_BASE_URL = 'https://ghost-proxy.internal.example/content/'
      mockFetch.mockResolvedValueOnce(browseResponse('pages', []))

      await provider.getEntryBySlug('pages', 'about')

      expect(requestAt(0).path).toBe('https://ghost-proxy.internal.example/content/pages/')
      expect(requestAt(0).params.get('key')).toBe(KEY)
    })

    it('still requires GHOST_URL when GHOST_BASE_URL is set', async () => {
      process.env.GHOST_BASE_URL = 'https://ghost-proxy.internal.example/content'
      delete process.env.GHOST_URL

      await expect(provider.getEntryBySlug('pages', 'about')).rejects.toThrow(
        /GHOST_URL is not set/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('allows http only for a loopback test double', async () => {
      process.env.GHOST_URL = 'http://localhost:2368'
      process.env.GHOST_BASE_URL = 'http://127.0.0.1:4010/ghost/api/content'
      mockFetch.mockResolvedValueOnce(browseResponse('posts', []))
      await provider.getEntry('x', { contentType: 'posts' })
      expect(requestAt(0).path).toBe('http://127.0.0.1:4010/ghost/api/content/posts/')

      process.env.GHOST_BASE_URL = 'http://ghost-proxy.example.com/ghost/api/content'
      await expect(provider.getEntry('x', { contentType: 'posts' })).rejects.toThrow(
        /GHOST_BASE_URL is invalid/,
      )
    })

    it('registers every secret definition with the secrets registry', () => {
      expect(cmsGhostSecretDefinitions.map((definition) => definition.key)).toEqual([
        'GHOST_URL',
        'GHOST_CONTENT_API_KEY',
        'GHOST_BASE_URL',
      ])
      expect(getSecretDefinition('GHOST_URL')?.required).toBe(true)
      expect(getSecretDefinition('GHOST_CONTENT_API_KEY')?.required).toBe(true)
      expect(getSecretDefinition('GHOST_BASE_URL')?.required).toBe(false)
      const keyPattern = new RegExp(getSecretDefinition('GHOST_CONTENT_API_KEY')?.pattern ?? '')
      expect(keyPattern.test(KEY)).toBe(true)
      expect(keyPattern.test(getSecretDefinition('GHOST_CONTENT_API_KEY')?.example ?? '')).toBe(
        true,
      )
    })
  })

  describe('requests', () => {
    it('sends a GET with Accept-Version v5.0, the key as a query parameter, redirects refused and a timeout', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', [postRaw]))

      await provider.getEntry(postRaw.id, { contentType: 'posts' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const request = requestAt(0)
      expect(request.path).toBe(`${API}/posts/`)
      expect(request.init.method).toBe('GET')
      expect(request.init.redirect).toBe('error')
      expect(request.init.signal).toBeInstanceOf(AbortSignal)
      expect(request.headers.get('accept-version')).toBe('v5.0')
      expect(GHOST_ACCEPT_VERSION).toBe('v5.0')
      expect(request.headers.get('accept')).toBe('application/json')
      expect(request.headers.get('authorization')).toBeNull()
      expect(request.params.get('key')).toBe(KEY)
      expect(request.params.get('filter')).toBe(`id:'${postRaw.id}'`)
      expect(request.params.get('limit')).toBe('1')
      expect(request.params.get('include')).toBe('authors,tags')
    })

    it('URL-encodes the filter so NQL + and , survive the query string', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', []))

      await provider.listEntries({
        contentType: 'posts',
        filters: { tag: 'a+b,c', title: "it's" },
      })

      const [input] = mockFetch.mock.calls[0] ?? []
      expect(String(input)).toContain('filter=tag%3A%27a%2Bb%2Cc%27%2Btitle%3A%27it%5C%27s%27')
      expect(requestAt(0).params.get('filter')).toBe("tag:'a+b,c'+title:'it\\'s'")
    })
  })

  describe('getEntry', () => {
    it('maps a post to a CmsEntry with the whole Ghost object as fields', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', [postRaw]))

      const entry = await provider.getEntry(postRaw.id, { contentType: 'posts' })

      expect(entry).toEqual({
        id: postRaw.id,
        contentType: 'posts',
        slug: 'welcome',
        fields: postRaw,
        createdAt: postRaw.created_at,
        updatedAt: postRaw.updated_at,
        publishedAt: postRaw.published_at,
      })
      if (!entry) throw new Error('expected the post entry')
      expect(entry.fields).not.toBe(postRaw)
      expect(entry).not.toHaveProperty('locale')
    })

    it('resolves null when nothing matches', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('pages', []))

      await expect(
        provider.getEntry('5ddc9141c35e7700383b2999', { contentType: 'pages' }),
      ).resolves.toBeNull()
    })

    it('searches all four resources without contentType and answers the one that matches', async () => {
      mockFetch.mockImplementation(async (input) => {
        const resource = new URL(String(input)).pathname.split('/').filter(Boolean).at(-1) ?? ''
        return browseResponse(resource, resource === 'tags' ? [tagRaw] : [])
      })

      const entry = await provider.getEntry(tagRaw.id)

      expect(mockFetch).toHaveBeenCalledTimes(4)
      expect([0, 1, 2, 3].map((index) => requestAt(index).path).sort()).toEqual(
        [`${API}/authors/`, `${API}/pages/`, `${API}/posts/`, `${API}/tags/`].sort(),
      )
      expect(entry).toEqual({
        id: tagRaw.id,
        contentType: 'tags',
        slug: 'getting-started',
        fields: tagRaw,
      })
    })

    it('throws when one of the four searches fails rather than answering null', async () => {
      mockFetch.mockImplementation(async (input) => {
        const resource = new URL(String(input)).pathname.split('/').filter(Boolean).at(-1) ?? ''
        return resource === 'authors'
          ? errorResponse(500, { message: 'Internal error', type: 'InternalServerError' })
          : browseResponse(resource, [])
      })

      await expect(provider.getEntry(postRaw.id)).rejects.toBeInstanceOf(GhostApiError)
    })

    it('escapes quotes in the id instead of letting them end the NQL value', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', []))

      await provider.getEntry("x'+id:-null", { contentType: 'posts' })

      expect(requestAt(0).params.get('filter')).toBe("id:'x\\'+id:-null'")
    })

    it.each(['', '   ', 'abc\\'])(
      'resolves null for the id %j, which no Ghost entry has, without a request',
      async (id) => {
        await expect(provider.getEntry(id, { contentType: 'posts' })).resolves.toBeNull()
        await expect(provider.getEntry(id)).resolves.toBeNull()
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('refuses a singular or unknown content type, naming the four resources', async () => {
      const error = await rejectionOf(() => provider.getEntry('x', { contentType: 'post' }))

      expect(error).toBeInstanceOf(TypeError)
      expect(String(error)).toMatch(/'posts', 'pages', 'tags', 'authors'/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses a non-string id', async () => {
      await expect(provider.getEntry(5 as unknown as string)).rejects.toThrow(/id must be a string/)
    })

    it('throws a 404 as GhostApiError — a wrong GHOST_URL is never "not found"', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(404, { message: 'Resource not found', type: 'NotFoundError' }),
      )

      const error = await rejectionOf(() => provider.getEntry(postRaw.id, { contentType: 'posts' }))

      expect(error).toBeInstanceOf(GhostApiError)
      expect(error).toMatchObject({ status: 404, type: 'NotFoundError' })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(String(error)).toMatch(
        /no Ghost Content API at https:\/\/example\.ghost\.io\/ghost\/api\/content\/posts\/; check GHOST_URL/,
      )
      expect(String(error)).not.toContain(KEY)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-ghost',
        operation: 'getEntry',
        error: { name: 'GhostHttp404' },
        detail: 'NotFoundError',
      })
    })
  })

  describe('getEntryBySlug', () => {
    it('filters the resource by slug and maps the page', async () => {
      const pageRaw = { ...postRaw, id: '6000000000000000000000aa', slug: 'about' }
      mockFetch.mockResolvedValueOnce(browseResponse('pages', [pageRaw]))

      const entry = await provider.getEntryBySlug('pages', 'about')

      const request = requestAt(0)
      expect(request.path).toBe(`${API}/pages/`)
      expect(request.params.get('filter')).toBe("slug:'about'")
      expect(request.params.get('limit')).toBe('1')
      expect(request.params.get('include')).toBe('authors,tags')
      expect(entry).toMatchObject({ id: pageRaw.id, contentType: 'pages', slug: 'about' })
    })

    it('maps tags and authors, which have no timestamps, with their post counts', async () => {
      mockFetch
        .mockResolvedValueOnce(browseResponse('tags', [tagRaw]))
        .mockResolvedValueOnce(browseResponse('authors', [authorRaw]))

      const tag = await provider.getEntryBySlug('tags', 'getting-started')
      const author = await provider.getEntryBySlug('authors', 'cameron')

      expect(requestAt(0).params.get('include')).toBe('count.posts')
      expect(requestAt(1).params.get('include')).toBe('count.posts')
      expect(tag).toEqual({
        id: tagRaw.id,
        contentType: 'tags',
        slug: 'getting-started',
        fields: tagRaw,
      })
      expect(author).toEqual({
        id: authorRaw.id,
        contentType: 'authors',
        slug: 'cameron',
        fields: authorRaw,
      })
    })

    it('resolves null when no entry has the slug', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', []))

      await expect(provider.getEntryBySlug('posts', 'missing')).resolves.toBeNull()
    })

    it.each(['', ' ', 'trailing\\'])(
      'resolves null for the slug %j without a request',
      async (slug) => {
        await expect(provider.getEntryBySlug('posts', slug)).resolves.toBeNull()
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('refuses a missing content type and a non-string slug', async () => {
      await expect(provider.getEntryBySlug('', 'x')).rejects.toThrow(/contentType must be/)
      await expect(provider.getEntryBySlug('posts', 7 as unknown as string)).rejects.toThrow(
        /slug must be a string/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when Ghost answers an item without an id', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', [{ slug: 'x' }]))

      const error = await rejectionOf(() => provider.getEntryBySlug('posts', 'x'))

      expect(error).toBeInstanceOf(GhostApiError)
      expect(String(error)).toMatch(/posts item without an id/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GhostInvalidResponse' } }),
      )
    })
  })

  describe('preview', () => {
    it.each([
      ['getEntry', () => provider.getEntry('x', { contentType: 'posts', preview: true })],
      ['getEntryBySlug', () => provider.getEntryBySlug('posts', 'x', { preview: true })],
      ['listEntries', () => provider.listEntries({ contentType: 'posts', preview: true })],
    ])(
      '%s refuses preview: true with a tagged 503 instead of returning published content',
      async (_name, run) => {
        const error = await rejectionOf(run)

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toMatch(/Ghost draft preview \(preview: true\) is not available/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('refuses preview even for an id that cannot match', async () => {
      await expect(provider.getEntry('', { preview: true })).rejects.toThrow(
        /preview: true\) is not available/,
      )
    })

    it('reads normally with preview: false', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', []))

      await expect(
        provider.getEntry('x', { contentType: 'posts', preview: false }),
      ).resolves.toBeNull()
    })
  })

  describe('listEntries', () => {
    it('lists the newest-updated first with the default page size and reports the total', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', [postRaw], { limit: 100, total: 1 }))

      const result = await provider.listEntries({ contentType: 'posts' })

      const request = requestAt(0)
      expect(request.path).toBe(`${API}/posts/`)
      expect(request.params.get('order')).toBe('updated_at desc,id asc')
      expect(request.params.get('limit')).toBe('100')
      expect(request.params.get('page')).toBe('1')
      expect(request.params.get('include')).toBe('authors,tags')
      expect(request.params.has('filter')).toBe(false)
      expect(result).toEqual({
        items: [expect.objectContaining({ id: postRaw.id, contentType: 'posts' })],
        total: 1,
        limit: 100,
        offset: 0,
      })
    })

    it('joins equality filters into one NQL AND filter and applies orderBy', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', [], { limit: 10, total: 0 }))

      await provider.listEntries({
        contentType: 'posts',
        filters: { tag: 'news', featured: true, 'authors.slug': 'jane' },
        orderBy: { field: 'published_at', direction: 'desc' },
        limit: 10,
      })

      const request = requestAt(0)
      expect(request.params.get('filter')).toBe("tag:'news'+featured:true+authors.slug:'jane'")
      expect(request.params.get('order')).toBe('published_at desc,id asc')
    })

    it('reads the page holding an aligned window', async () => {
      mockFetch.mockResolvedValueOnce(
        browseResponse('posts', posts(20, 10), { page: 3, limit: 10, total: 95 }),
      )

      const result = await provider.listEntries({ contentType: 'posts', limit: 10, offset: 20 })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(requestAt(0).params.get('limit')).toBe('10')
      expect(requestAt(0).params.get('page')).toBe('3')
      expect(result.items.map((entry) => entry.id)).toEqual(posts(20, 10).map((post) => post.id))
      expect(result).toMatchObject({ total: 95, limit: 10, offset: 20 })
    })

    it('reads an unaligned window with one larger page and slices it', async () => {
      mockFetch.mockResolvedValueOnce(
        browseResponse('posts', posts(0, 15), { page: 1, limit: 15, total: 40 }),
      )

      const result = await provider.listEntries({ contentType: 'posts', limit: 10, offset: 5 })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(requestAt(0).params.get('limit')).toBe('15')
      expect(requestAt(0).params.get('page')).toBe('1')
      expect(result.items.map((entry) => entry.id)).toEqual(posts(5, 10).map((post) => post.id))
    })

    it('reads a window over 100 entries as 100-record pages, stopping at a short page', async () => {
      mockFetch
        .mockResolvedValueOnce(browseResponse('posts', posts(100, 100), { limit: 100, total: 230 }))
        .mockResolvedValueOnce(browseResponse('posts', posts(200, 30), { limit: 100, total: 230 }))

      const result = await provider.listEntries({ contentType: 'posts', limit: 300, offset: 150 })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(0).params.get('page')).toBe('2')
      expect(requestAt(1).params.get('page')).toBe('3')
      expect(requestAt(1).params.get('limit')).toBe('100')
      expect(result.items.map((entry) => entry.id)).toEqual(posts(150, 80).map((post) => post.id))
      expect(result).toMatchObject({ total: 230, limit: 300, offset: 150 })
    })

    it('answers limit 0 with no items and the total from a one-record read', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', posts(0, 1), { limit: 1, total: 42 }))

      const result = await provider.listEntries({ contentType: 'posts', limit: 0, offset: 30 })

      expect(requestAt(0).params.get('limit')).toBe('1')
      expect(requestAt(0).params.get('page')).toBe('1')
      expect(result).toEqual({ items: [], total: 42, limit: 0, offset: 30 })
    })

    it('answers an empty page past the end', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('tags', [], { page: 9, limit: 10, total: 3 }))

      await expect(
        provider.listEntries({ contentType: 'tags', limit: 10, offset: 80 }),
      ).resolves.toEqual({ items: [], total: 3, limit: 10, offset: 80 })
    })

    it('throws when Ghost applies a different page size than requested', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', posts(0, 15), { limit: 15 }))

      const error = await rejectionOf(() =>
        provider.listEntries({ contentType: 'posts', limit: 10, offset: 20 }),
      )

      expect(error).toBeInstanceOf(GhostApiError)
      expect(String(error)).toMatch(/page of 10 posts with page size 15/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GhostPageSizeMismatch' } }),
      )
    })

    it('throws when a page holds more records than requested', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { posts: posts(0, 12), meta: { pagination: { total: 12 } } }),
      )

      await expect(
        provider.listEntries({ contentType: 'posts', limit: 10 }),
      ).rejects.toBeInstanceOf(GhostApiError)
    })

    it('omits total when Ghost sends no pagination', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { authors: [authorRaw] }))

      const result = await provider.listEntries({ contentType: 'authors', limit: 5 })

      expect(result).toEqual({
        items: [expect.objectContaining({ id: authorRaw.id, contentType: 'authors' })],
        limit: 5,
        offset: 0,
      })
      expect(requestAt(0).params.get('include')).toBe('count.posts')
    })

    it.each([
      [{ contentType: 'post' }, /contentType must be a Ghost Content API resource/],
      [{ contentType: 'posts', filters: { 'tag:-x': 'y' } }, /filters key must be a field name/],
      [{ contentType: 'posts', filters: { title: 'x\\' } }, /ends with a backslash/],
      [{ contentType: 'posts', filters: { title: '' } }, /is an empty string/],
      [{ contentType: 'posts', filters: { featured: 'yes' } }, /must be true or false/],
      [{ contentType: 'posts', orderBy: { field: 'a b', direction: 'asc' } }, /orderBy\.field/],
      [{ contentType: 'posts', limit: 1001 }, /limit must be a whole number from 0 to 1000/],
      [{ contentType: 'posts', offset: -1 }, /offset must be a whole number/],
      [{ contentType: 'posts', locale: '' }, /locale must be a non-empty string/],
    ])('refuses invalid options %j without a request', async (options, expected) => {
      await expect(
        provider.listEntries(options as Parameters<typeof provider.listEntries>[0]),
      ).rejects.toThrow(expected)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses options that are not an object', async () => {
      await expect(
        provider.listEntries(null as unknown as { contentType: string }),
      ).rejects.toThrow(/listEntries options must be an object/)
    })
  })

  describe('locale', () => {
    it('checks and otherwise ignores locale by default (Ghost has no per-entry locale)', async () => {
      mockFetch.mockResolvedValueOnce(browseResponse('posts', [postRaw]))

      const result = await provider.listEntries({ contentType: 'posts', locale: 'en-US' })

      expect(requestAt(0).params.has('filter')).toBe(false)
      expect(result.items[0]).not.toHaveProperty('locale')
    })

    it("with localeTags, filters posts and pages by Ghost's #<locale> internal tag and reports the locale", async () => {
      const localized = createProvider({ localeTags: true })
      mockFetch
        .mockResolvedValueOnce(browseResponse('posts', [postRaw]))
        .mockResolvedValueOnce(browseResponse('pages', [postRaw]))
        .mockResolvedValueOnce(browseResponse('posts', [postRaw]))

      const list = await localized.listEntries({
        contentType: 'posts',
        locale: 'pt-BR',
        filters: { featured: true },
      })
      const page = await localized.getEntryBySlug('pages', 'welcome', { locale: 'de' })
      const post = await localized.getEntry(postRaw.id, { contentType: 'posts', locale: 'fr' })

      expect(requestAt(0).params.get('filter')).toBe("featured:true+tag:'hash-pt-br'")
      expect(requestAt(1).params.get('filter')).toBe("slug:'welcome'+tag:'hash-de'")
      expect(requestAt(2).params.get('filter')).toBe(`id:'${postRaw.id}'+tag:'hash-fr'`)
      expect(list.items[0]?.locale).toBe('pt-BR')
      expect(page?.locale).toBe('de')
      expect(post?.locale).toBe('fr')
    })

    it('with localeTags, leaves tags and authors unfiltered', async () => {
      const localized = createProvider({ localeTags: true })
      mockFetch.mockResolvedValueOnce(browseResponse('tags', [tagRaw]))

      const result = await localized.listEntries({ contentType: 'tags', locale: 'de' })

      expect(requestAt(0).params.has('filter')).toBe(false)
      expect(result.items[0]).not.toHaveProperty('locale')
    })

    it('with localeTags, refuses a locale that cannot be a tag slug', async () => {
      const localized = createProvider({ localeTags: true })

      await expect(localized.listEntries({ contentType: 'tags', locale: 'pt_BR' })).rejects.toThrow(
        /locale must be a language tag such as de or pt-BR/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses a non-boolean localeTags option', () => {
      expect(() => createProvider({ localeTags: 'yes' as unknown as boolean })).toThrow(
        /localeTags must be true or false/,
      )
    })
  })

  describe('failures', () => {
    it('throws an untagged GhostApiError for a 401 with the type and a hint naming the key setting', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(401, { message: 'Unknown Content API Key', errorType: 'UnauthorizedError' }),
      )

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'posts' }))

      expect(error).toBeInstanceOf(GhostApiError)
      expect(error).toMatchObject({ name: 'GhostApiError', status: 401, type: 'UnauthorizedError' })
      expect(error).not.toHaveProperty('statusCode')
      expect(String(error)).toMatch(
        /Ghost API error 401 \(UnauthorizedError\): Unknown Content API Key — check GHOST_CONTENT_API_KEY/,
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-ghost',
        operation: 'listEntries',
        error: { name: 'GhostHttp401' },
        detail: 'UnauthorizedError',
      })
    })

    it("carries Ghost's filter error code", async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(400, {
          message: 'Request not understood error, cannot list posts.',
          context: 'Error parsing filter',
          type: 'BadRequestError',
          code: 'FILTER_KEY_REFUSED',
        }),
      )

      const error = await rejectionOf(() =>
        provider.listEntries({ contentType: 'posts', filters: { secret_field: 'x' } }),
      )

      expect(error).toMatchObject({
        status: 400,
        type: 'BadRequestError',
        code: 'FILTER_KEY_REFUSED',
      })
      expect(String(error)).toMatch(
        /400 \(BadRequestError, FILTER_KEY_REFUSED\): Request not understood error, cannot list posts\. Error parsing filter/,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GhostHttp400' }, detail: 'FILTER_KEY_REFUSED' }),
      )
    })

    it('keeps the start of a non-JSON error body, with the key redacted', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(`<html>502 Bad Gateway for /posts/?key=${KEY}</html>`, { status: 502 }),
      )

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'posts' }))

      expect(error).toMatchObject({ status: 502 })
      expect((error as GhostApiError).body).toBe(
        '<html>502 Bad Gateway for /posts/?key=[GHOST_CONTENT_API_KEY]</html>',
      )
      expect(JSON.stringify(error)).not.toContain(KEY)
    })

    it('throws GhostApiError for a network failure', async () => {
      const cause = new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') })
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'posts' }))

      expect(error).toBeInstanceOf(GhostApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect(String(error)).toMatch(/failed before a response arrived/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GhostNetworkError' } }),
      )
    })

    it('names a refused redirect and the setting to fix', async () => {
      mockFetch.mockRejectedValueOnce(
        new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
      )

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'posts' }))

      expect(String(error)).toMatch(/redirects are refused — set GHOST_URL to the exact API URL/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GhostRedirect' } }),
      )
    })

    it('throws GhostApiError for a timeout', async () => {
      mockFetch.mockRejectedValueOnce(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      )

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'posts' }))

      expect(error).toBeInstanceOf(GhostApiError)
      expect(String(error)).toMatch(new RegExp(`timed out after ${GHOST_TIMEOUT_MS} ms`))
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'GhostTimeout' } }),
      )
    })

    it('throws GhostApiError for a 200 body without the resource list', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { pages: [] }))

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'posts' }))

      expect(error).toBeInstanceOf(GhostApiError)
      expect(String(error)).toMatch(/without a posts list/)
    })
  })

  describe('through @molecule/api-cms', () => {
    it('serves the core read functions once bonded', async () => {
      setProvider(provider)
      mockFetch
        .mockResolvedValueOnce(browseResponse('posts', [postRaw]))
        .mockResolvedValueOnce(browseResponse('posts', [postRaw]))
        .mockResolvedValueOnce(browseResponse('posts', [postRaw], { limit: 1, total: 12 }))

      const byId = await cmsGetEntry(postRaw.id, { contentType: 'posts' })
      const bySlug = await cmsGetEntryBySlug('posts', 'welcome')
      const page = await cmsListEntries({ contentType: 'posts', limit: 1 })

      expect(byId?.id).toBe(postRaw.id)
      expect(bySlug?.slug).toBe('welcome')
      expect(page).toMatchObject({ total: 12, limit: 1, offset: 0 })
      expect(page.items).toHaveLength(1)
    })
  })
})
