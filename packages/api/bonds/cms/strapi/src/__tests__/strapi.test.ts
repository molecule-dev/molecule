/**
 * Tests for the Strapi CMS provider.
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
  cmsStrapiSecretDefinitions,
  createProvider,
  isPrivateNetworkHost,
  provider,
  STRAPI_MAX_LIMIT,
  STRAPI_TIMEOUT_MS,
  StrapiApiError,
  type StrapiVersion,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const API_TOKEN = 'strapi-test-api-token'
const SERVER = 'https://cms.example.com'
const API = `${SERVER}/api`

const providerV4 = createProvider({ version: 4 })

/**
 * Builds a Strapi media file record as Strapi 5 returns it (Strapi 4 returns
 * the same attributes inside `{ data: { id, attributes } }`).
 * @param id - The file's integer ID.
 * @param name - The file name.
 * @param url - The file URL.
 * @returns The file record without its ID.
 */
const fileAttributes = (id: number, name: string, url: string): Record<string, unknown> => ({
  name,
  alternativeText: `Alt ${id}`,
  caption: null,
  width: 1200,
  height: 630,
  formats: { thumbnail: { url: `/uploads/thumbnail_${name}` } },
  hash: `hash_${id}`,
  ext: '.png',
  mime: 'image/png',
  size: 48.21,
  url,
  previewUrl: null,
  provider: 'local',
  provider_metadata: null,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
})

const coverFile = {
  id: 7,
  documentId: 'file-doc-7',
  ...fileAttributes(7, 'cover.png', '/uploads/cover.png'),
}

const coverAsset = {
  id: '7',
  url: 'https://cms.example.com/uploads/cover.png',
  title: 'cover.png',
  mimeType: 'image/png',
  width: 1200,
  height: 630,
  sizeBytes: 48210,
}

const author = {
  id: 3,
  documentId: 'author-doc-3',
  name: 'Ada',
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-01T10:00:00.000Z',
  publishedAt: '2026-10-01T10:00:00.000Z',
}

const body = [{ type: 'paragraph', children: [{ type: 'text', text: 'Hi there' }] }]

const entryV5 = {
  id: 12,
  documentId: 'a1b2c3d4e5f6g7h8i9j0k1l2',
  title: 'Hello, world',
  slug: 'hello-world',
  body,
  cover: coverFile,
  author,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  publishedAt: '2026-12-02T10:00:00.000Z',
  locale: 'en',
}

const mappedEntry = {
  id: 'a1b2c3d4e5f6g7h8i9j0k1l2',
  contentType: 'articles',
  slug: 'hello-world',
  locale: 'en',
  fields: { title: 'Hello, world', slug: 'hello-world', body, cover: coverAsset, author },
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  publishedAt: '2026-12-02T10:00:00.000Z',
}

const entryV4 = {
  id: 12,
  attributes: {
    title: 'Hello, world',
    slug: 'hello-world',
    body,
    cover: { data: { id: 7, attributes: fileAttributes(7, 'cover.png', '/uploads/cover.png') } },
    gallery: {
      data: [
        {
          id: 8,
          attributes: fileAttributes(8, 'one.png', 'https://bucket.s3.amazonaws.com/one.png'),
        },
      ],
    },
    author: { data: { id: 3, attributes: { name: 'Ada' } } },
    tags: { data: [] },
    editor: { data: null },
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    publishedAt: '2026-12-02T10:00:00.000Z',
    locale: 'en',
  },
}

/**
 * Builds a JSON `Response`.
 * @param status - HTTP status.
 * @param json - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, json: unknown): Response =>
  new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } })

/**
 * Builds Strapi's 200 collection answer.
 * @param data - The entries.
 * @param pagination - `meta.pagination` (defaults to the entry count, start 0, limit 100).
 * @returns The response.
 */
const collectionResponse = (
  data: unknown[],
  pagination: Record<string, unknown> = { start: 0, limit: 100, total: data.length },
): Response => jsonResponse(200, { data, meta: { pagination } })

/**
 * Builds a Strapi error answer.
 * @param status - HTTP status.
 * @param name - Strapi's error name.
 * @param message - The error message.
 * @returns The response.
 */
const errorResponse = (status: number, name: string, message: string): Response =>
  jsonResponse(status, { data: null, error: { status, name, message, details: {} } })

/**
 * Decodes one request the client made.
 * @param index - Which fetch call (0-based).
 * @returns The path URL, ordered query parameters, init and headers.
 */
const requestAt = (
  index: number,
): { path: string; params: [string, string][]; init: RequestInit; headers: Headers } => {
  const [input, init] = mockFetch.mock.calls[index] ?? []
  if (!init) throw new Error(`fetch call ${index} was made without init`)
  const url = new URL(String(input))
  return {
    path: `${url.origin}${url.pathname}`,
    params: [...url.searchParams.entries()],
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

describe('@molecule/api-cms-strapi', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.STRAPI_URL = SERVER
    delete process.env.STRAPI_API_TOKEN
    delete process.env.STRAPI_BASE_URL
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    process.env = originalEnv
    vi.unstubAllGlobals()
  })

  describe('configuration', () => {
    it('throws a tagged 503 naming STRAPI_URL when it is missing, without a request', async () => {
      delete process.env.STRAPI_URL

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'articles' }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/STRAPI_URL is not set/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads published content without a token and sends no Authorization header', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.listEntries({ contentType: 'articles' })

      expect(requestAt(0).path).toBe(`${API}/articles`)
      expect(requestAt(0).headers.has('authorization')).toBe(false)
    })

    it('sends STRAPI_API_TOKEN as a Bearer header, never in the URL', async () => {
      process.env.STRAPI_API_TOKEN = API_TOKEN
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.listEntries({ contentType: 'articles' })

      expect(requestAt(0).headers.get('authorization')).toBe(`Bearer ${API_TOKEN}`)
      expect(String(mockFetch.mock.calls[0]?.[0])).not.toContain(API_TOKEN)
    })

    it('needs STRAPI_API_TOKEN for a preview read instead of reading drafts as the Public role', async () => {
      const error = await rejectionOf(() =>
        provider.getEntry('doc-1', { contentType: 'articles', preview: true }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/STRAPI_API_TOKEN is not set — Strapi draft preview/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a token that cannot be a header value, without echoing it', async () => {
      process.env.STRAPI_API_TOKEN = 'abc def-secret'

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'articles' }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/STRAPI_API_TOKEN is invalid/)
      expect(String(error)).not.toContain('def-secret')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads the environment on each call, not at import time', async () => {
      mockFetch
        .mockResolvedValueOnce(collectionResponse([]))
        .mockResolvedValueOnce(collectionResponse([]))

      await provider.listEntries({ contentType: 'articles' })
      process.env.STRAPI_URL = 'https://other.example.com'
      await provider.listEntries({ contentType: 'articles' })

      expect(requestAt(0).path).toBe(`${API}/articles`)
      expect(requestAt(1).path).toBe('https://other.example.com/api/articles')
    })

    it('sends API requests to STRAPI_BASE_URL but keeps media URLs on STRAPI_URL', async () => {
      process.env.STRAPI_BASE_URL = 'http://strapi:1337/api/'
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV5]))

      const entry = await provider.getEntry(entryV5.documentId, { contentType: 'articles' })

      expect(requestAt(0).path).toBe('http://strapi:1337/api/articles')
      expect(entry?.fields.cover).toEqual(coverAsset)
    })

    it('keeps a STRAPI_URL path for the API and for relative media URLs', async () => {
      process.env.STRAPI_URL = 'https://example.com/cms/'
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV5]))

      const entry = await provider.getEntry(entryV5.documentId, { contentType: 'articles' })

      expect(requestAt(0).path).toBe('https://example.com/cms/api/articles')
      expect(entry?.fields.cover).toMatchObject({
        url: 'https://example.com/cms/uploads/cover.png',
      })
    })

    it.each([
      'http://localhost:1337',
      'http://127.0.0.1:1337',
      'http://strapi:1337',
      'http://cms.internal',
      'http://cms.local',
      'http://my-app.flycast',
      'http://10.0.0.5',
      'http://172.20.1.2',
      'http://192.168.1.10:1337',
      'http://[::1]:1337',
      'http://[fdaa:0:1::3]:1337',
    ])('allows http for the private-network host %s', async (url) => {
      process.env.STRAPI_URL = url
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await expect(provider.listEntries({ contentType: 'articles' })).resolves.toMatchObject({
        items: [],
      })
      expect(requestAt(0).path).toBe(`${new URL(url).origin}/api/articles`)
    })

    it.each([
      '::not a url',
      'http://cms.example.com',
      'http://8.8.8.8',
      'http://172.32.0.1',
      'http://169.254.169.254',
      'http://[2001:db8::1]',
      'ftp://cms.example.com',
      'https://cms.example.com/?a=1',
      'https://cms.example.com/#x',
    ])('rejects STRAPI_URL %s without a request', async (url) => {
      process.env.STRAPI_URL = url

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'articles' }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/STRAPI_URL is invalid/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects credentials in a URL without echoing them', async () => {
      process.env.STRAPI_BASE_URL = 'https://' + 'admin:hunter2' + '@cms.example.com/api'

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'articles' }))

      expect(String(error)).toMatch(/STRAPI_BASE_URL is invalid.*without a user name or password/)
      expect(String(error)).not.toContain('hunter2')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('classifies private-network hosts', () => {
      expect(isPrivateNetworkHost('strapi')).toBe(true)
      expect(isPrivateNetworkHost('api.localhost')).toBe(true)
      expect(isPrivateNetworkHost('172.15.0.1')).toBe(false)
      expect(isPrivateNetworkHost('[fd::1]')).toBe(false)
      expect(isPrivateNetworkHost('cms.example.com')).toBe(false)
    })

    it('registers every secret definition with the secrets registry', () => {
      expect(cmsStrapiSecretDefinitions.map((definition) => definition.key)).toEqual([
        'STRAPI_URL',
        'STRAPI_API_TOKEN',
        'STRAPI_BASE_URL',
      ])
      expect(getSecretDefinition('STRAPI_URL')?.required).toBe(true)
      expect(getSecretDefinition('STRAPI_API_TOKEN')?.required).toBe(false)
      expect(getSecretDefinition('STRAPI_BASE_URL')?.required).toBe(false)
    })
  })

  describe('getEntry (Strapi 5)', () => {
    it('filters the content type by documentId, populating one level', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV5]))

      await provider.getEntry(entryV5.documentId, { contentType: 'articles' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const request = requestAt(0)
      expect(request.path).toBe(`${API}/articles`)
      expect(request.params).toEqual([
        ['filters[documentId][$eq]', entryV5.documentId],
        ['populate', '*'],
        ['pagination[start]', '0'],
        ['pagination[limit]', '1'],
        ['pagination[withCount]', 'false'],
      ])
      expect(request.init.method).toBe('GET')
      expect(request.init.redirect).toBe('error')
      expect(request.init.signal).toBeInstanceOf(AbortSignal)
      expect(request.headers.get('accept')).toBe('application/json')
    })

    it('maps the entry, resolving populated media and keeping relations as returned', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV5]))

      await expect(
        provider.getEntry(entryV5.documentId, { contentType: 'articles' }),
      ).resolves.toEqual(mappedEntry)
    })

    it('resolves null when nothing matches', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await expect(provider.getEntry('missing', { contentType: 'articles' })).resolves.toBeNull()
    })

    it('resolves null for an empty id without a request (an empty filter would match every entry)', async () => {
      await expect(provider.getEntry(' ', { contentType: 'articles' })).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('needs options.contentType, naming the fix', async () => {
      await expect(provider.getEntry('doc-1')).rejects.toThrow(
        /getEntry needs options\.contentType with Strapi.*contentType: 'articles'/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      '../users',
      'articles/1',
      'Articles',
      'blog_posts',
      'articles?populate=*',
      '',
      'a%2Fb',
      '-articles',
      'articles-',
      'blog--posts',
      'x'.repeat(101),
    ])('rejects the content type %j before any request', async (contentType) => {
      await expect(provider.getEntry('doc-1', { contentType })).rejects.toThrow(
        /contentType must be a Strapi API ID in kebab-case/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('keeps a hostile id inside the single documentId filter value', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))
      const id = 'x&filters[$or][0][id][$gt]=0&status=draft'

      await provider.getEntry(id, { contentType: 'articles' })

      const { params } = requestAt(0)
      expect(params[0]).toEqual(['filters[documentId][$eq]', id])
      expect(params.filter(([key]) => key.startsWith('filters'))).toHaveLength(1)
      expect(params.some(([key]) => key === 'status')).toBe(false)
    })

    it('reads a locale and drafts with status=draft and the token, without a publish time', async () => {
      process.env.STRAPI_API_TOKEN = API_TOKEN
      mockFetch.mockResolvedValueOnce(
        collectionResponse([{ ...entryV5, locale: 'de', publishedAt: null }]),
      )

      const entry = await provider.getEntry(entryV5.documentId, {
        contentType: 'articles',
        locale: 'de',
        preview: true,
      })

      expect(requestAt(0).params).toEqual([
        ['filters[documentId][$eq]', entryV5.documentId],
        ['locale', 'de'],
        ['status', 'draft'],
        ['populate', '*'],
        ['pagination[start]', '0'],
        ['pagination[limit]', '1'],
        ['pagination[withCount]', 'false'],
      ])
      expect(requestAt(0).headers.get('authorization')).toBe(`Bearer ${API_TOKEN}`)
      expect(entry).toMatchObject({ locale: 'de' })
      expect(entry).not.toHaveProperty('publishedAt')
    })

    it('treats a non-boolean preview flag as a published read', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.getEntry('doc-1', {
        contentType: 'articles',
        preview: 'true' as unknown as boolean,
      })

      expect(requestAt(0).params.some(([key]) => key === 'status')).toBe(false)
    })

    it('rejects an empty locale before any request', async () => {
      await expect(
        provider.getEntry('doc-1', { contentType: 'articles', locale: '' }),
      ).rejects.toThrow(/locale must be a non-empty string/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a VersionMismatch naming the fix when Strapi answers in the Strapi 4 format', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV4]))

      const error = await rejectionOf(() => provider.getEntry('12', { contentType: 'articles' }))

      expect(error).toBeInstanceOf(StrapiApiError)
      expect(error).toMatchObject({ code: 'VersionMismatch' })
      expect(String(error)).toMatch(/createProvider\(\{ version: 4 \}\)/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'getEntry',
        error: { name: 'StrapiVersionMismatch' },
        detail: 'VersionMismatch',
      })
    })

    it('throws StrapiApiError when an item is not an entry', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([{ title: 'no id' }]))

      await expect(provider.getEntry('doc-1', { contentType: 'articles' })).rejects.toThrow(
        /not a Strapi 5 entry/,
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'getEntry',
        error: { name: 'StrapiInvalidResponse' },
      })
    })
  })

  describe('getEntry (Strapi 4)', () => {
    it('filters by the integer id and flattens attributes, relations and media wrappers', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV4]))

      const entry = await providerV4.getEntry('12', { contentType: 'articles' })

      expect(requestAt(0).params[0]).toEqual(['filters[id][$eq]', '12'])
      expect(entry).toEqual({
        id: '12',
        contentType: 'articles',
        slug: 'hello-world',
        locale: 'en',
        fields: {
          title: 'Hello, world',
          slug: 'hello-world',
          body,
          cover: coverAsset,
          gallery: [
            {
              ...coverAsset,
              id: '8',
              url: 'https://bucket.s3.amazonaws.com/one.png',
              title: 'one.png',
            },
          ],
          author: { id: 3, name: 'Ada' },
          tags: [],
          editor: null,
        },
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-02T10:00:00.000Z',
        publishedAt: '2026-12-02T10:00:00.000Z',
      })
    })

    it('reads drafts with publicationState=preview', async () => {
      process.env.STRAPI_API_TOKEN = API_TOKEN
      mockFetch.mockResolvedValueOnce(
        collectionResponse([{ id: 12, attributes: { ...entryV4.attributes, publishedAt: null } }]),
      )

      const entry = await providerV4.getEntry('12', { contentType: 'articles', preview: true })

      expect(requestAt(0).params).toContainEqual(['publicationState', 'preview'])
      expect(requestAt(0).params.some(([key]) => key === 'status')).toBe(false)
      expect(entry).not.toHaveProperty('publishedAt')
    })

    it.each(['doc-1', '0', '012', '1.5', '2147483648', ' 12'])(
      'resolves null for %j, which no Strapi 4 entry can have, without a request',
      async (id) => {
        await expect(providerV4.getEntry(id, { contentType: 'articles' })).resolves.toBeNull()
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('throws a VersionMismatch when Strapi answers in the Strapi 5 format', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV5]))

      const error = await rejectionOf(() => providerV4.getEntry('12', { contentType: 'articles' }))

      expect(error).toMatchObject({ code: 'VersionMismatch' })
      expect(String(error)).toMatch(/set up for Strapi 4: bond createProvider\(\)/)
    })

    it('throws StrapiApiError when an item is not an entry', async () => {
      mockFetch.mockResolvedValueOnce(
        collectionResponse([{ id: 12, title: 'flat, no documentId' }]),
      )

      await expect(providerV4.getEntry('12', { contentType: 'articles' })).rejects.toThrow(
        /not a Strapi 4 entry/,
      )
    })
  })

  describe('createProvider', () => {
    it.each([3, '5', null])('rejects version %j', (version) => {
      expect(() => createProvider({ version: version as unknown as StrapiVersion })).toThrow(
        /version must be 4 or 5/,
      )
    })

    it.each([
      'slug.current',
      'url-handle',
      '',
      '1slug',
      'slug[$ne]',
      'constructor',
      '__proto__',
      null,
    ])('rejects slugField %j', (slugField) => {
      expect(() => createProvider({ slugField: slugField as unknown as string })).toThrow(
        /slugField must be/,
      )
    })
  })

  describe('getEntryBySlug', () => {
    it('filters the content type by the slug attribute, newest first', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryV5]))

      const entry = await provider.getEntryBySlug('articles', 'hello-world', { locale: 'en' })

      expect(requestAt(0).path).toBe(`${API}/articles`)
      expect(requestAt(0).params).toEqual([
        ['filters[slug][$eq]', 'hello-world'],
        ['locale', 'en'],
        ['populate', '*'],
        ['sort[0]', 'updatedAt:desc'],
        ['sort[1]', 'id:asc'],
        ['pagination[start]', '0'],
        ['pagination[limit]', '1'],
        ['pagination[withCount]', 'false'],
      ])
      expect(entry).toEqual(mappedEntry)
    })

    it('resolves null for an unknown slug, and for an empty slug without a request', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await expect(provider.getEntryBySlug('articles', 'nope')).resolves.toBeNull()
      await expect(provider.getEntryBySlug('articles', '')).resolves.toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('rejects an invalid content type or a non-string slug', async () => {
      await expect(provider.getEntryBySlug('', 'x')).rejects.toThrow(/contentType must be/)
      await expect(provider.getEntryBySlug('articles', 5 as unknown as string)).rejects.toThrow(
        /slug must be a string/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('uses the configured slug attribute for the filter and the mapping', async () => {
      const custom = createProvider({ slugField: 'handle' })
      const { slug: _slug, ...rest } = entryV5
      mockFetch.mockResolvedValueOnce(collectionResponse([{ ...rest, handle: 'hello' }]))

      const entry = await custom.getEntryBySlug('articles', 'hello')

      expect(requestAt(0).params[0]).toEqual(['filters[handle][$eq]', 'hello'])
      expect(entry).toMatchObject({ slug: 'hello', fields: { handle: 'hello' } })
    })

    it('throws SlugFieldMissing instead of serving an entry the slug filter did not select', async () => {
      const { slug: _slug, ...withoutSlug } = entryV5
      mockFetch.mockResolvedValueOnce(collectionResponse([withoutSlug]))

      const error = await rejectionOf(() => provider.getEntryBySlug('articles', 'hello-world'))

      expect(error).toBeInstanceOf(StrapiApiError)
      expect(error).toMatchObject({ code: 'SlugFieldMissing' })
      expect(String(error)).toMatch(/createProvider\(\{ slugField:/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'getEntryBySlug',
        error: { name: 'StrapiSlugFieldMissing' },
        detail: 'SlugFieldMissing',
      })
    })
  })

  describe('listEntries', () => {
    it('sends filters, locale, draft flag, sort and paging as query parameters', async () => {
      process.env.STRAPI_API_TOKEN = API_TOKEN
      mockFetch.mockResolvedValueOnce(
        collectionResponse([entryV5], { start: 20, limit: 10, total: 42 }),
      )

      const page = await provider.listEntries({
        contentType: 'blog-posts',
        locale: 'en',
        preview: true,
        filters: { category: 'news', 'author.name': 'Ada', featured: true, rating: 4.5 },
        orderBy: { field: 'publishedAt', direction: 'desc' },
        limit: 10,
        offset: 20,
      })

      expect(requestAt(0).path).toBe(`${API}/blog-posts`)
      expect(requestAt(0).params).toEqual([
        ['filters[category][$eq]', 'news'],
        ['filters[author][name][$eq]', 'Ada'],
        ['filters[featured][$eq]', 'true'],
        ['filters[rating][$eq]', '4.5'],
        ['locale', 'en'],
        ['status', 'draft'],
        ['populate', '*'],
        ['sort[0]', 'publishedAt:desc'],
        ['sort[1]', 'id:asc'],
        ['pagination[start]', '20'],
        ['pagination[limit]', '10'],
        ['pagination[withCount]', 'true'],
      ])
      expect(page).toEqual({
        items: [{ ...mappedEntry, contentType: 'blog-posts' }],
        total: 42,
        limit: 10,
        offset: 20,
      })
    })

    it('defaults to 100 entries from offset 0, most recently updated first', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await expect(provider.listEntries({ contentType: 'articles' })).resolves.toEqual({
        items: [],
        total: 0,
        limit: 100,
        offset: 0,
      })
      expect(requestAt(0).params).toEqual([
        ['populate', '*'],
        ['sort[0]', 'updatedAt:desc'],
        ['sort[1]', 'id:asc'],
        ['pagination[start]', '0'],
        ['pagination[limit]', '100'],
        ['pagination[withCount]', 'true'],
      ])
    })

    it('reports the page size Strapi applied when its maxLimit is lower than the request', async () => {
      mockFetch.mockResolvedValueOnce(
        collectionResponse([entryV5], { start: 0, limit: 100, total: 640 }),
      )

      const page = await provider.listEntries({ contentType: 'articles', limit: 500 })

      expect(requestAt(0).params).toContainEqual(['pagination[limit]', '500'])
      expect(page).toMatchObject({ total: 640, limit: 100, offset: 0 })
    })

    it('answers limit 0 with no items and the total (Strapi serves at least one)', async () => {
      mockFetch.mockResolvedValueOnce(
        collectionResponse([entryV5], { start: 0, limit: 1, total: 9 }),
      )

      await expect(provider.listEntries({ contentType: 'articles', limit: 0 })).resolves.toEqual({
        items: [],
        total: 9,
        limit: 0,
        offset: 0,
      })
      expect(requestAt(0).params).toContainEqual(['pagination[limit]', '1'])
    })

    it('leaves total unset when Strapi does not report it', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [entryV5], meta: {} }))

      const page = await provider.listEntries({ contentType: 'articles' })

      expect(page).not.toHaveProperty('total')
      expect(page).toMatchObject({ limit: 100, offset: 0 })
    })

    it('sorts by id without a duplicate tie-breaker', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.listEntries({
        contentType: 'articles',
        orderBy: { field: 'id', direction: 'desc' },
      })

      expect(requestAt(0).params.filter(([key]) => key.startsWith('sort'))).toEqual([
        ['sort[0]', 'id:desc'],
      ])
    })

    it('lists a single type as its one entry, paging it locally', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, { data: { ...entryV5, slug: undefined }, meta: {} }),
        )
        .mockResolvedValueOnce(jsonResponse(200, { data: entryV5, meta: {} }))
        .mockResolvedValueOnce(jsonResponse(200, { data: null, meta: {} }))

      const page = await provider.listEntries({ contentType: 'homepage' })
      expect(requestAt(0).path).toBe(`${API}/homepage`)
      expect(page).toMatchObject({ total: 1, limit: 100, offset: 0 })
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({ id: entryV5.documentId, contentType: 'homepage' })

      await expect(
        provider.listEntries({ contentType: 'homepage', offset: 1 }),
      ).resolves.toMatchObject({ items: [], total: 1 })
      await expect(provider.listEntries({ contentType: 'homepage' })).resolves.toMatchObject({
        items: [],
        total: 0,
      })
    })

    it.each([
      'title[$ne]',
      '$or',
      'title.$eq',
      'a-b',
      '1abc',
      '',
      'a..b',
      'title&populate=*',
      'constructor',
      '__proto__',
      'author.toString',
    ])('rejects the filter key %j before any request', async (key) => {
      await expect(
        provider.listEntries({
          contentType: 'articles',
          filters: Object.fromEntries([[key, 'x']]),
        }),
      ).rejects.toThrow(/filters key must be an attribute name/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([[{ nested: true }], [null], [Number.NaN], [['a']]])(
      'rejects filter value %j',
      async (value) => {
        await expect(
          provider.listEntries({
            contentType: 'articles',
            filters: { title: value as unknown as string },
          }),
        ).rejects.toThrow(/filters\.title must be a string, a finite number or a boolean/)
      },
    )

    it('rejects filters that are not an object', async () => {
      await expect(
        provider.listEntries({
          contentType: 'articles',
          filters: 'title=x' as unknown as Record<string, string>,
        }),
      ).rejects.toThrow(/filters must be an object/)
    })

    it('rejects an invalid orderBy', async () => {
      await expect(
        provider.listEntries({
          contentType: 'articles',
          orderBy: { field: 'title:asc,id', direction: 'asc' },
        }),
      ).rejects.toThrow(/orderBy\.field must be an attribute name/)
      await expect(
        provider.listEntries({
          contentType: 'articles',
          orderBy: { field: 'title', direction: 'DESC' as 'desc' },
        }),
      ).rejects.toThrow(/orderBy\.direction must be 'asc' or 'desc'/)
      await expect(
        provider.listEntries({
          contentType: 'articles',
          orderBy: 'title' as unknown as { field: string; direction: 'asc' },
        }),
      ).rejects.toThrow(/orderBy must be \{ field, direction \}/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it(`accepts limit ${STRAPI_MAX_LIMIT} and rejects anything above it`, async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))
      await provider.listEntries({ contentType: 'articles', limit: STRAPI_MAX_LIMIT })
      expect(requestAt(0).params).toContainEqual(['pagination[limit]', String(STRAPI_MAX_LIMIT)])

      await expect(
        provider.listEntries({ contentType: 'articles', limit: STRAPI_MAX_LIMIT + 1 }),
      ).rejects.toThrow(RangeError)
    })

    it.each([[-1], [2.5], [Number.NaN]])('rejects limit %s', async (limit) => {
      await expect(provider.listEntries({ contentType: 'articles', limit })).rejects.toThrow(
        /limit must be a whole number from 0 to 1000/,
      )
    })

    it.each([[-5], [0.5]])('rejects offset %s', async (offset) => {
      await expect(provider.listEntries({ contentType: 'articles', offset })).rejects.toThrow(
        /offset must be a whole number/,
      )
    })

    it('rejects a missing content type or options', async () => {
      await expect(provider.listEntries({ contentType: '' })).rejects.toThrow(
        /contentType must be a Strapi API ID/,
      )
      await expect(
        provider.listEntries(null as unknown as { contentType: string }),
      ).rejects.toThrow(/listEntries options must be an object/)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('media', () => {
    it('resolves files in multiple media, components and dynamic zones', async () => {
      const cdnFile = { id: 9, ...fileAttributes(9, 'cdn.png', '//cdn.example.com/cdn.png') }
      const s3File = {
        id: 10,
        ...fileAttributes(10, 's3.png', 'https://bucket.s3.amazonaws.com/s3.png'),
      }
      mockFetch.mockResolvedValueOnce(
        collectionResponse([
          {
            ...entryV5,
            gallery: [coverFile, cdnFile],
            seo: { id: 1, metaTitle: 'Hello', shareImage: s3File },
            blocks: [{ __component: 'shared.media', id: 2, file: coverFile }],
          },
        ]),
      )

      const entry = await provider.getEntry(entryV5.documentId, { contentType: 'articles' })

      expect(entry?.fields.gallery).toEqual([
        coverAsset,
        { ...coverAsset, id: '9', url: 'https://cdn.example.com/cdn.png', title: 'cdn.png' },
      ])
      expect(entry?.fields.seo).toEqual({
        id: 1,
        metaTitle: 'Hello',
        shareImage: {
          ...coverAsset,
          id: '10',
          url: 'https://bucket.s3.amazonaws.com/s3.png',
          title: 's3.png',
        },
      })
      expect(entry?.fields.blocks).toEqual([
        { __component: 'shared.media', id: 2, file: coverAsset },
      ])
    })

    it('keeps a file whose URL is not http(s) as Strapi returned it', async () => {
      const hostile = { id: 11, ...fileAttributes(11, 'x.png', 'javascript:alert(1)') }
      mockFetch.mockResolvedValueOnce(collectionResponse([{ ...entryV5, cover: hostile }]))

      const entry = await provider.getEntry(entryV5.documentId, { contentType: 'articles' })

      expect(entry?.fields.cover).toEqual(hostile)
    })

    it('omits optional asset properties Strapi does not report', async () => {
      const bare = { id: 12, name: '', hash: 'h', mime: '', provider: 'local', url: '/uploads/f' }
      mockFetch.mockResolvedValueOnce(collectionResponse([{ ...entryV5, cover: bare }]))

      const entry = await provider.getEntry(entryV5.documentId, { contentType: 'articles' })

      expect(entry?.fields.cover).toEqual({ id: '12', url: 'https://cms.example.com/uploads/f' })
    })
  })

  describe('getAsset', () => {
    it('filters the media library by the integer file id', async () => {
      process.env.STRAPI_API_TOKEN = API_TOKEN
      mockFetch.mockResolvedValueOnce(jsonResponse(200, [coverFile]))

      await expect(provider.getAsset?.('7')).resolves.toEqual(coverAsset)
      expect(requestAt(0).path).toBe(`${API}/upload/files`)
      expect(requestAt(0).params).toEqual([['filters[id][$eq]', '7']])
      expect(requestAt(0).headers.get('authorization')).toBe(`Bearer ${API_TOKEN}`)
    })

    it('reads a { data } wrapper and a Strapi 4 entity too', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: [{ id: 7, attributes: fileAttributes(7, 'cover.png', '/uploads/cover.png') }],
        }),
      )

      await expect(providerV4.getAsset?.('7')).resolves.toEqual(coverAsset)
    })

    it('resolves null for a missing file or one without a URL', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, []))
        .mockResolvedValueOnce(jsonResponse(200, [{ id: 7, name: 'no-url' }]))
        .mockResolvedValueOnce(jsonResponse(200, ['not a file']))

      await expect(provider.getAsset?.('7')).resolves.toBeNull()
      await expect(provider.getAsset?.('7')).resolves.toBeNull()
      await expect(provider.getAsset?.('7')).resolves.toBeNull()
    })

    it.each(['', 'abc', '7 ', '-1', '99999999999'])(
      'resolves null for the id %j, which no file can have, without a request',
      async (id) => {
        await expect(provider.getAsset?.(id)).resolves.toBeNull()
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('throws when the body is not a list of files', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 7 }))

      await expect(provider.getAsset?.('7')).rejects.toThrow(/not a list of upload files/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'getAsset',
        error: { name: 'StrapiInvalidResponse' },
      })
    })
  })

  describe('failures', () => {
    it('throws an untagged StrapiApiError for a 401 and reports it without the token', async () => {
      process.env.STRAPI_API_TOKEN = API_TOKEN
      mockFetch.mockResolvedValueOnce(
        errorResponse(401, 'UnauthorizedError', 'Missing or invalid credentials'),
      )

      const error = await rejectionOf(() => provider.getEntry('doc-1', { contentType: 'articles' }))

      expect(error).toBeInstanceOf(StrapiApiError)
      expect(error).toMatchObject({
        status: 401,
        code: 'UnauthorizedError',
        name: 'StrapiApiError',
      })
      expect(String(error)).toMatch(
        /Strapi API error 401 \(UnauthorizedError\): Missing or invalid credentials — check STRAPI_API_TOKEN/,
      )
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'getEntry',
        error: { name: 'StrapiHttp401' },
        detail: 'UnauthorizedError',
      })
      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(API_TOKEN)
      expect(String(error)).not.toContain(API_TOKEN)
    })

    it('throws for a 404 (an unknown content type or a wrong URL) instead of resolving null', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(404, 'NotFoundError', 'Not Found'))

      const error = await rejectionOf(() => provider.getEntryBySlug('artcles', 'hello-world'))

      expect(error).toMatchObject({ status: 404, code: 'NotFoundError' })
      expect(String(error)).toMatch(/check the content type/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'getEntryBySlug',
        error: { name: 'StrapiHttp404' },
        detail: 'NotFoundError',
      })
    })

    it('reports a 400 ValidationError for a filter on an unknown attribute', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(400, 'ValidationError', 'Invalid key nope'))

      await expect(
        provider.listEntries({ contentType: 'articles', filters: { nope: 'x' } }),
      ).rejects.toMatchObject({ status: 400, code: 'ValidationError' })
    })

    it('keeps the start of a non-JSON error body', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => provider.getAsset?.('7') ?? Promise.resolve())

      expect(error).toMatchObject({ status: 502, body: '<html>Bad gateway</html>' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'getAsset',
        error: { name: 'StrapiHttp502' },
      })
    })

    it('wraps a network failure', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'articles' }))

      expect(error).toBeInstanceOf(StrapiApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'listEntries',
        error: { name: 'StrapiNetworkError' },
      })
    })

    it('reports a timeout distinctly', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'articles' }))

      expect(String(error)).toContain(`timed out after ${STRAPI_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-strapi',
        operation: 'listEntries',
        error: { name: 'StrapiTimeout' },
      })
    })

    it.each([[[{ id: 1, username: 'u' }]], [{ items: [] }], ['not json']])(
      'throws when a 200 body is not a Content API response: %j',
      async (json) => {
        mockFetch.mockResolvedValueOnce(
          typeof json === 'string' ? new Response(json, { status: 200 }) : jsonResponse(200, json),
        )

        await expect(provider.listEntries({ contentType: 'articles' })).rejects.toThrow(
          /not a Content API response/,
        )
        expect(trackBondFailure).toHaveBeenCalledWith({
          bond: 'cms-strapi',
          operation: 'listEntries',
          error: { name: 'StrapiInvalidResponse' },
        })
      },
    )
  })

  describe('bonded through @molecule/api-cms', () => {
    it('serves the core read functions', async () => {
      setProvider(provider)
      mockFetch
        .mockResolvedValueOnce(collectionResponse([entryV5]))
        .mockResolvedValueOnce(collectionResponse([entryV5]))
        .mockResolvedValueOnce(collectionResponse([entryV5], { start: 0, limit: 100, total: 7 }))

      await expect(cmsGetEntryBySlug('articles', 'hello-world')).resolves.toMatchObject({
        fields: { cover: coverAsset },
      })
      await expect(
        cmsGetEntry(entryV5.documentId, { contentType: 'articles' }),
      ).resolves.toMatchObject({ slug: 'hello-world' })
      await expect(cmsListEntries({ contentType: 'articles' })).resolves.toMatchObject({ total: 7 })
    })
  })
})
