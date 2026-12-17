/**
 * Tests for the Contentful CMS provider.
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
  cmsContentfulSecretDefinitions,
  CONTENTFUL_MAX_LIMIT,
  CONTENTFUL_TIMEOUT_MS,
  ContentfulApiError,
  createProvider,
  provider,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const ACCESS_TOKEN = 'cda-test-access-token'
const PREVIEW_TOKEN = 'cpa-test-preview-token'
const DELIVERY = 'https://cdn.contentful.com/spaces/space1/environments/master'
const PREVIEW = 'https://preview.contentful.com/spaces/space1/environments/master'

const assetLink = (id: string): Record<string, unknown> => ({
  sys: { type: 'Link', linkType: 'Asset', id },
})

const entryRaw = {
  metadata: { tags: [] },
  sys: {
    space: { sys: { type: 'Link', linkType: 'Space', id: 'space1' } },
    id: 'entry-1',
    type: 'Entry',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    environment: { sys: { id: 'master', type: 'Link', linkType: 'Environment' } },
    revision: 3,
    contentType: { sys: { type: 'Link', linkType: 'ContentType', id: 'blogPost' } },
    locale: 'en-US',
  },
  fields: {
    title: 'Hello, world',
    slug: 'hello-world',
    heroImage: assetLink('asset-1'),
    author: { sys: { type: 'Link', linkType: 'Entry', id: 'author-1' } },
  },
}

const assetRaw = {
  metadata: { tags: [] },
  sys: { id: 'asset-1', type: 'Asset', createdAt: '2026-11-01T10:00:00.000Z', locale: 'en-US' },
  fields: {
    title: 'Hero',
    description: 'The hero image',
    file: {
      url: '//images.ctfassets.net/space1/asset-1/abc/hero.png',
      details: { size: 48213, image: { width: 1200, height: 630 } },
      fileName: 'hero.png',
      contentType: 'image/png',
    },
  },
}

const heroAsset = {
  id: 'asset-1',
  url: 'https://images.ctfassets.net/space1/asset-1/abc/hero.png',
  title: 'Hero',
  mimeType: 'image/png',
  width: 1200,
  height: 630,
  sizeBytes: 48213,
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
 * Builds Contentful's 200 collection answer.
 * @param items - The items.
 * @param includes - Linked resources, if any.
 * @param total - The match count (defaults to the item count).
 * @returns The response.
 */
const collectionResponse = (
  items: unknown[],
  includes?: Record<string, unknown[]>,
  total = items.length,
): Response =>
  jsonResponse(200, {
    sys: { type: 'Array' },
    total,
    skip: 0,
    limit: 100,
    items,
    ...(includes ? { includes } : {}),
  })

/**
 * Builds a Contentful error answer.
 * @param status - HTTP status.
 * @param id - Contentful's error ID.
 * @param message - The error message.
 * @returns The response.
 */
const errorResponse = (status: number, id: string, message: string): Response =>
  jsonResponse(status, { sys: { type: 'Error', id }, message, requestId: 'req-1' })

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

describe('@molecule/api-cms-contentful', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.CONTENTFUL_SPACE_ID = 'space1'
    process.env.CONTENTFUL_ACCESS_TOKEN = ACCESS_TOKEN
    delete process.env.CONTENTFUL_PREVIEW_TOKEN
    delete process.env.CONTENTFUL_ENVIRONMENT
    delete process.env.CONTENTFUL_BASE_URL
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    process.env = originalEnv
    vi.unstubAllGlobals()
  })

  describe('configuration', () => {
    it.each(['CONTENTFUL_SPACE_ID', 'CONTENTFUL_ACCESS_TOKEN'])(
      'throws a tagged 503 naming %s when it is missing, without a request',
      async (key) => {
        delete process.env[key]

        const error = await rejectionOf(() => provider.getEntry('entry-1'))

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toMatch(new RegExp(`${key} is not set`))
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('needs CONTENTFUL_PREVIEW_TOKEN for a preview read instead of falling back to published content', async () => {
      const error = await rejectionOf(() => provider.getEntry('entry-1', { preview: true }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/CONTENTFUL_PREVIEW_TOKEN is not set/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads previews with only the preview token configured', async () => {
      delete process.env.CONTENTFUL_ACCESS_TOKEN
      process.env.CONTENTFUL_PREVIEW_TOKEN = PREVIEW_TOKEN
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await expect(provider.getEntry('entry-1', { preview: true })).resolves.toBeNull()
      expect(requestAt(0).headers.get('authorization')).toBe(`Bearer ${PREVIEW_TOKEN}`)
    })

    it('rejects a malformed space ID without echoing it', async () => {
      process.env.CONTENTFUL_SPACE_ID = 'space1/../other'

      const error = await rejectionOf(() => provider.getEntry('entry-1'))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/CONTENTFUL_SPACE_ID is invalid/)
      expect(String(error)).not.toContain('other')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a malformed environment', async () => {
      process.env.CONTENTFUL_ENVIRONMENT = 'master?x=1'

      await expect(provider.getEntry('entry-1')).rejects.toThrow(
        /CONTENTFUL_ENVIRONMENT is invalid/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a token that cannot be a header value, without echoing it', async () => {
      process.env.CONTENTFUL_ACCESS_TOKEN = 'cda-part one\r\nX-Injected: 1'

      const error = await rejectionOf(() => provider.getEntry('entry-1'))

      expect(String(error)).toMatch(/CONTENTFUL_ACCESS_TOKEN is invalid/)
      expect(String(error)).not.toContain('cda-part')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('uses CONTENTFUL_ENVIRONMENT', async () => {
      process.env.CONTENTFUL_ENVIRONMENT = 'staging-2026.12'
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.getEntry('entry-1')

      expect(requestAt(0).path).toBe(
        'https://cdn.contentful.com/spaces/space1/environments/staging-2026.12/entries',
      )
    })

    it('reads the environment on each call, not at import time', async () => {
      delete process.env.CONTENTFUL_SPACE_ID
      await expect(provider.getEntry('entry-1')).rejects.toThrow(/CONTENTFUL_SPACE_ID/)

      process.env.CONTENTFUL_SPACE_ID = 'late99'
      mockFetch.mockResolvedValueOnce(collectionResponse([]))
      await provider.getEntry('entry-1')

      expect(requestAt(0).path).toBe(
        'https://cdn.contentful.com/spaces/late99/environments/master/entries',
      )
    })

    it('sends delivery and preview reads to CONTENTFUL_BASE_URL, trimming a trailing slash', async () => {
      process.env.CONTENTFUL_BASE_URL = 'https://contentful-proxy.internal.example/'
      process.env.CONTENTFUL_PREVIEW_TOKEN = PREVIEW_TOKEN
      mockFetch.mockImplementation(async () => collectionResponse([]))

      await provider.getEntry('entry-1')
      await provider.getEntry('entry-1', { preview: true })

      const base = 'https://contentful-proxy.internal.example/spaces/space1/environments/master'
      expect(requestAt(0).path).toBe(`${base}/entries`)
      expect(requestAt(0).headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
      expect(requestAt(1).path).toBe(`${base}/entries`)
      expect(requestAt(1).headers.get('authorization')).toBe(`Bearer ${PREVIEW_TOKEN}`)
    })

    it('allows an http CONTENTFUL_BASE_URL only for a loopback test double', async () => {
      process.env.CONTENTFUL_BASE_URL = 'http://127.0.0.1:4010'
      mockFetch.mockResolvedValueOnce(collectionResponse([]))
      await provider.getEntry('entry-1')
      expect(requestAt(0).path).toBe(
        'http://127.0.0.1:4010/spaces/space1/environments/master/entries',
      )

      process.env.CONTENTFUL_BASE_URL = 'http://contentful-proxy.example.com'
      await expect(provider.getEntry('entry-1')).rejects.toThrow(/CONTENTFUL_BASE_URL is invalid/)
    })

    it.each(['::not a url', 'https://proxy.example.com/?a=1', 'https://proxy.example.com/#x'])(
      'rejects CONTENTFUL_BASE_URL %s',
      async (value) => {
        process.env.CONTENTFUL_BASE_URL = value

        await expect(provider.getEntry('entry-1')).rejects.toThrow(/CONTENTFUL_BASE_URL is invalid/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('registers every secret definition with the secrets registry', () => {
      expect(cmsContentfulSecretDefinitions.map((definition) => definition.key)).toEqual([
        'CONTENTFUL_SPACE_ID',
        'CONTENTFUL_ACCESS_TOKEN',
        'CONTENTFUL_PREVIEW_TOKEN',
        'CONTENTFUL_ENVIRONMENT',
        'CONTENTFUL_BASE_URL',
      ])
      expect(getSecretDefinition('CONTENTFUL_SPACE_ID')?.required).toBe(true)
      expect(getSecretDefinition('CONTENTFUL_ACCESS_TOKEN')?.required).toBe(true)
      expect(getSecretDefinition('CONTENTFUL_PREVIEW_TOKEN')?.required).toBe(false)
      expect(getSecretDefinition('CONTENTFUL_ENVIRONMENT')?.default).toBe('master')
    })
  })

  describe('getEntry', () => {
    it('queries the entries collection by sys.id on the Delivery API with a Bearer token', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryRaw], { Asset: [assetRaw] }))

      await provider.getEntry('entry-1')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const request = requestAt(0)
      expect(request.path).toBe(`${DELIVERY}/entries`)
      expect(request.params).toEqual([
        ['sys.id', 'entry-1'],
        ['limit', '1'],
        ['include', '1'],
      ])
      expect(request.init.method).toBe('GET')
      expect(request.init.redirect).toBe('error')
      expect(request.init.signal).toBeInstanceOf(AbortSignal)
      expect(request.headers.get('accept')).toBe('application/json')
      expect(request.headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
      expect(String(mockFetch.mock.calls[0]?.[0])).not.toContain(ACCESS_TOKEN)
    })

    it('adds content_type and locale when given', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.getEntry('entry-1', { contentType: 'blogPost', locale: 'de-DE' })

      expect(requestAt(0).params).toEqual([
        ['sys.id', 'entry-1'],
        ['limit', '1'],
        ['include', '1'],
        ['content_type', 'blogPost'],
        ['locale', 'de-DE'],
      ])
    })

    it('maps the entry and resolves its included asset link, keeping entry links', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryRaw], { Asset: [assetRaw] }))

      const entry = await provider.getEntry('entry-1')

      expect(entry).toEqual({
        id: 'entry-1',
        contentType: 'blogPost',
        slug: 'hello-world',
        locale: 'en-US',
        fields: {
          title: 'Hello, world',
          slug: 'hello-world',
          heroImage: heroAsset,
          author: { sys: { type: 'Link', linkType: 'Entry', id: 'author-1' } },
        },
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-02T10:00:00.000Z',
        publishedAt: '2026-12-02T10:00:00.000Z',
      })
    })

    it('resolves null when the collection is empty', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await expect(provider.getEntry('missing')).resolves.toBeNull()
    })

    it('resolves null for an empty id without a request (an empty sys.id would match every entry)', async () => {
      await expect(provider.getEntry('')).resolves.toBeNull()
      await expect(provider.getEntry('  ')).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('keeps a hostile id inside the single sys.id value', async () => {
      const hostile = 'x&content_type=secret&select=fields.password'
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.getEntry(hostile)

      expect(requestAt(0).params).toEqual([
        ['sys.id', hostile],
        ['limit', '1'],
        ['include', '1'],
      ])
    })

    it('rejects an empty content type or locale before any request', async () => {
      await expect(provider.getEntry('entry-1', { contentType: '' })).rejects.toThrow(
        /contentType must be a non-empty string/,
      )
      await expect(provider.getEntry('entry-1', { locale: ' ' })).rejects.toThrow(
        /locale must be a non-empty string/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads drafts from the Preview API with the preview token and no publish time', async () => {
      process.env.CONTENTFUL_PREVIEW_TOKEN = PREVIEW_TOKEN
      mockFetch.mockResolvedValueOnce(collectionResponse([entryRaw]))

      const entry = await provider.getEntry('entry-1', { preview: true })

      const request = requestAt(0)
      expect(request.path).toBe(`${PREVIEW}/entries`)
      expect(request.headers.get('authorization')).toBe(`Bearer ${PREVIEW_TOKEN}`)
      expect(entry?.updatedAt).toBe('2026-12-02T10:00:00.000Z')
      expect(entry).not.toHaveProperty('publishedAt')
    })

    it('treats a non-boolean preview flag as a published read', async () => {
      process.env.CONTENTFUL_PREVIEW_TOKEN = PREVIEW_TOKEN
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.getEntry('entry-1', { preview: 'yes' as unknown as boolean })

      expect(requestAt(0).path).toBe(`${DELIVERY}/entries`)
      expect(requestAt(0).headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
    })

    it('throws ContentfulApiError when an item is not an entry', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([{ sys: { id: 'x' }, fields: {} }]))

      const error = await rejectionOf(() => provider.getEntry('x'))

      expect(error).toBeInstanceOf(ContentfulApiError)
      expect(String(error)).toMatch(/not an entry/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-contentful',
        operation: 'getEntry',
        error: { name: 'ContentfulInvalidResponse' },
      })
    })

    it('maps an entry with no fields to empty fields', async () => {
      const { fields: _fields, ...bare } = entryRaw
      mockFetch.mockResolvedValueOnce(collectionResponse([bare]))

      await expect(provider.getEntry('entry-1')).resolves.toMatchObject({ fields: {} })
    })
  })

  describe('getEntryBySlug', () => {
    it('filters the content type by fields.slug, newest first', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryRaw], { Asset: [assetRaw] }))

      const entry = await provider.getEntryBySlug('blogPost', 'hello-world', { locale: 'en-US' })

      expect(requestAt(0).path).toBe(`${DELIVERY}/entries`)
      expect(requestAt(0).params).toEqual([
        ['content_type', 'blogPost'],
        ['fields.slug', 'hello-world'],
        ['limit', '1'],
        ['include', '1'],
        ['order', '-sys.updatedAt,sys.id'],
        ['locale', 'en-US'],
      ])
      expect(entry?.fields.heroImage).toEqual(heroAsset)
    })

    it('resolves null for an unknown slug, and for an empty slug without a request', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await expect(provider.getEntryBySlug('blogPost', 'missing')).resolves.toBeNull()
      await expect(provider.getEntryBySlug('blogPost', '')).resolves.toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('rejects an empty content type', async () => {
      await expect(provider.getEntryBySlug('', 'hello-world')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('uses the configured slug field for the filter and the mapping', async () => {
      const custom = createProvider({ slugField: 'urlHandle' })
      mockFetch.mockResolvedValueOnce(
        collectionResponse([
          { ...entryRaw, fields: { title: 'About', urlHandle: 'about', slug: 'ignored' } },
        ]),
      )

      const entry = await custom.getEntryBySlug('page', 'about')

      expect(requestAt(0).params).toContainEqual(['fields.urlHandle', 'about'])
      expect(entry?.slug).toBe('about')
    })

    it.each(['slug.current', 'url-handle', '', '1slug', 'slug[ne]'])(
      'rejects slugField %j at creation',
      (slugField) => {
        expect(() => createProvider({ slugField })).toThrow(
          /slugField must be a Contentful field ID/,
        )
      },
    )
  })

  describe('listEntries', () => {
    it('sends content type, locale, filters, order and paging as query parameters', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryRaw], { Asset: [assetRaw] }, 31))

      const page = await provider.listEntries({
        contentType: 'blogPost',
        locale: 'en-US',
        filters: { category: 'news', featured: true, rating: 5, 'sys.id': 'entry-1' },
        orderBy: { field: 'publishDate', direction: 'desc' },
        limit: 10,
        offset: 20,
      })

      expect(requestAt(0).params).toEqual([
        ['content_type', 'blogPost'],
        ['locale', 'en-US'],
        ['fields.category', 'news'],
        ['fields.featured', 'true'],
        ['fields.rating', '5'],
        ['sys.id', 'entry-1'],
        ['order', '-fields.publishDate,sys.id'],
        ['limit', '10'],
        ['skip', '20'],
        ['include', '1'],
      ])
      expect(page.total).toBe(31)
      expect(page.limit).toBe(10)
      expect(page.offset).toBe(20)
      expect(page.items).toHaveLength(1)
      expect(page.items[0]?.fields.heroImage).toEqual(heroAsset)
    })

    it('defaults to 100 entries from offset 0, most recently updated first', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      const page = await provider.listEntries({ contentType: 'blogPost' })

      expect(requestAt(0).params).toEqual([
        ['content_type', 'blogPost'],
        ['order', '-sys.updatedAt,sys.id'],
        ['limit', '100'],
        ['skip', '0'],
        ['include', '1'],
      ])
      expect(page).toEqual({ items: [], total: 0, limit: 100, offset: 0 })
    })

    it('orders ascending by a sys field as given', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.listEntries({
        contentType: 'blogPost',
        orderBy: { field: 'sys.createdAt', direction: 'asc' },
      })

      expect(requestAt(0).params).toContainEqual(['order', 'sys.createdAt,sys.id'])
    })

    it('keeps a filter key that names a Contentful parameter inside fields.*', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))

      await provider.listEntries({ contentType: 'blogPost', filters: { select: 'x', query: 'y' } })

      const keys = requestAt(0).params.map(([key]) => key)
      expect(keys).toContain('fields.select')
      expect(keys).toContain('fields.query')
      expect(keys).not.toContain('select')
      expect(keys).not.toContain('query')
    })

    it.each(['title[ne]', 'fields.title[exists]', 'a-b', '1abc', '', 'a..b', 'title&select'])(
      'rejects filter key %j before any request',
      async (key) => {
        const error = await rejectionOf(() =>
          provider.listEntries({ contentType: 'blogPost', filters: { [key]: 'x' } }),
        )

        expect(error).toBeInstanceOf(TypeError)
        expect(String(error)).toMatch(/filters key must be a field name/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('rejects two filter keys for the same Contentful field', async () => {
      await expect(
        provider.listEntries({
          contentType: 'blogPost',
          filters: { slug: 'a', 'fields.slug': 'b' },
        }),
      ).rejects.toThrow(/filters fields\.slug a second time/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([[{ nested: true }], [null], [Number.NaN], [['a']]])(
      'rejects filter value %j',
      async (value) => {
        await expect(
          provider.listEntries({
            contentType: 'blogPost',
            filters: { title: value as unknown as string },
          }),
        ).rejects.toThrow(/filters\.title must be a string, a finite number or a boolean/)
      },
    )

    it('rejects filters that are not an object', async () => {
      await expect(
        provider.listEntries({
          contentType: 'blogPost',
          filters: 'title=x' as unknown as Record<string, string>,
        }),
      ).rejects.toThrow(/filters must be an object/)
    })

    it('rejects an invalid orderBy field or direction', async () => {
      await expect(
        provider.listEntries({
          contentType: 'blogPost',
          orderBy: { field: 'title,-sys.id', direction: 'asc' },
        }),
      ).rejects.toThrow(/orderBy\.field must be a field name/)
      await expect(
        provider.listEntries({
          contentType: 'blogPost',
          orderBy: { field: 'title', direction: 'DESC' as 'desc' },
        }),
      ).rejects.toThrow(/orderBy\.direction must be 'asc' or 'desc'/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it(`accepts limit ${CONTENTFUL_MAX_LIMIT} and rejects anything above it`, async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([]))
      await provider.listEntries({ contentType: 'blogPost', limit: CONTENTFUL_MAX_LIMIT })
      expect(requestAt(0).params).toContainEqual(['limit', String(CONTENTFUL_MAX_LIMIT)])

      await expect(
        provider.listEntries({ contentType: 'blogPost', limit: CONTENTFUL_MAX_LIMIT + 1 }),
      ).rejects.toThrow(RangeError)
    })

    it.each([[-1], [2.5], [Number.NaN]])('rejects limit %s', async (limit) => {
      await expect(provider.listEntries({ contentType: 'blogPost', limit })).rejects.toThrow(
        /limit must be a whole number from 0 to 1000/,
      )
    })

    it.each([[-5], [0.5]])('rejects offset %s', async (offset) => {
      await expect(provider.listEntries({ contentType: 'blogPost', offset })).rejects.toThrow(
        /offset must be a whole number/,
      )
    })

    it('rejects a missing content type', async () => {
      await expect(provider.listEntries({ contentType: '' })).rejects.toThrow(
        /contentType must be a non-empty string/,
      )
      await expect(
        provider.listEntries(null as unknown as { contentType: string }),
      ).rejects.toThrow(/listEntries options must be an object/)
    })
  })

  describe('asset links', () => {
    it('resolves links in arrays and rich text, and keeps links to assets not included', async () => {
      const richText = {
        nodeType: 'document',
        data: {},
        content: [
          {
            nodeType: 'embedded-asset-block',
            data: { target: assetLink('asset-1') },
            content: [],
          },
        ],
      }
      mockFetch.mockResolvedValueOnce(
        collectionResponse(
          [
            {
              ...entryRaw,
              fields: {
                gallery: [assetLink('asset-1'), assetLink('asset-unpublished')],
                body: richText,
              },
            },
          ],
          { Asset: [assetRaw], Entry: [] },
        ),
      )

      const entry = await provider.getEntry('entry-1')

      expect(entry?.fields.gallery).toEqual([heroAsset, assetLink('asset-unpublished')])
      expect(entry?.fields.body).toEqual({
        ...richText,
        content: [{ nodeType: 'embedded-asset-block', data: { target: heroAsset }, content: [] }],
      })
    })

    it('keeps links when the response has no includes', async () => {
      mockFetch.mockResolvedValueOnce(collectionResponse([entryRaw]))

      const entry = await provider.getEntry('entry-1')

      expect(entry?.fields.heroImage).toEqual(assetLink('asset-1'))
    })

    it("reads locale maps from a locale: '*' read and leaves slug unset", async () => {
      mockFetch.mockResolvedValueOnce(
        collectionResponse(
          [
            {
              ...entryRaw,
              sys: { ...entryRaw.sys, locale: undefined },
              fields: {
                slug: { 'en-US': 'hello-world', 'de-DE': 'hallo-welt' },
                heroImage: { 'en-US': assetLink('asset-1') },
              },
            },
          ],
          {
            Asset: [
              {
                ...assetRaw,
                fields: {
                  title: { 'en-US': 'Hero' },
                  file: { 'en-US': assetRaw.fields.file },
                },
              },
            ],
          },
        ),
      )

      const entry = await provider.getEntry('entry-1', { locale: '*' })

      expect(requestAt(0).params).toContainEqual(['locale', '*'])
      expect(entry).not.toHaveProperty('slug')
      expect(entry).not.toHaveProperty('locale')
      expect(entry?.fields.heroImage).toEqual({ 'en-US': heroAsset })
    })

    it('ignores included assets without a file', async () => {
      mockFetch.mockResolvedValueOnce(
        collectionResponse([entryRaw], {
          Asset: [{ sys: { id: 'asset-1', type: 'Asset' }, fields: { title: 'No file yet' } }],
        }),
      )

      const entry = await provider.getEntry('entry-1')

      expect(entry?.fields.heroImage).toEqual(assetLink('asset-1'))
    })
  })

  describe('getAsset', () => {
    it('queries the assets collection by sys.id with the delivery token', async () => {
      process.env.CONTENTFUL_PREVIEW_TOKEN = PREVIEW_TOKEN
      mockFetch.mockResolvedValueOnce(collectionResponse([assetRaw]))

      const asset = await provider.getAsset?.('asset-1')

      expect(asset).toEqual(heroAsset)
      expect(requestAt(0).path).toBe(`${DELIVERY}/assets`)
      expect(requestAt(0).params).toEqual([
        ['sys.id', 'asset-1'],
        ['limit', '1'],
      ])
      expect(requestAt(0).headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
    })

    it('falls back to the file name for the title and keeps an absolute URL as is', async () => {
      mockFetch.mockResolvedValueOnce(
        collectionResponse([
          {
            sys: { id: 'doc-1', type: 'Asset' },
            fields: {
              file: {
                url: 'https://assets.ctfassets.net/space1/doc-1/def/spec.pdf',
                details: { size: 1024 },
                fileName: 'spec.pdf',
                contentType: 'application/pdf',
              },
            },
          },
        ]),
      )

      await expect(provider.getAsset?.('doc-1')).resolves.toEqual({
        id: 'doc-1',
        url: 'https://assets.ctfassets.net/space1/doc-1/def/spec.pdf',
        title: 'spec.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
      })
    })

    it('resolves null for a missing asset or one without a file, and for an empty id without a request', async () => {
      mockFetch
        .mockResolvedValueOnce(collectionResponse([]))
        .mockResolvedValueOnce(
          collectionResponse([{ sys: { id: 'asset-2', type: 'Asset' }, fields: { title: 'x' } }]),
        )

      await expect(provider.getAsset?.('missing')).resolves.toBeNull()
      await expect(provider.getAsset?.('asset-2')).resolves.toBeNull()
      await expect(provider.getAsset?.('')).resolves.toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })
  })

  describe('failures', () => {
    it('throws an untagged ContentfulApiError for a 401 and reports it without the token', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(
          401,
          'AccessTokenInvalid',
          'The access token you sent could not be found or is invalid.',
        ),
      )

      const error = await rejectionOf(() => provider.getEntry('entry-1'))

      expect(error).toBeInstanceOf(ContentfulApiError)
      expect(error).toMatchObject({
        status: 401,
        code: 'AccessTokenInvalid',
        name: 'ContentfulApiError',
      })
      expect(String(error)).toMatch(
        /Contentful API error 401 \(AccessTokenInvalid\): The access token/,
      )
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-contentful',
        operation: 'getEntry',
        error: { name: 'ContentfulHttp401' },
        detail: 'AccessTokenInvalid',
      })
      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(ACCESS_TOKEN)
    })

    it('throws for a 404 (a wrong space or environment) instead of resolving null', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(404, 'NotFound', 'The resource could not be found.'),
      )

      const error = await rejectionOf(() => provider.getEntryBySlug('blogPost', 'hello-world'))

      expect(error).toMatchObject({ status: 404, code: 'NotFound' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-contentful',
        operation: 'getEntryBySlug',
        error: { name: 'ContentfulHttp404' },
        detail: 'NotFound',
      })
    })

    it('reports a 400 InvalidQuery and a 429 RateLimitExceeded with their codes', async () => {
      mockFetch
        .mockResolvedValueOnce(errorResponse(400, 'InvalidQuery', 'No field with id "nope" found.'))
        .mockResolvedValueOnce(
          errorResponse(429, 'RateLimitExceeded', 'You have exceeded the rate limit.'),
        )

      await expect(
        provider.listEntries({ contentType: 'blogPost', filters: { nope: 'x' } }),
      ).rejects.toMatchObject({ status: 400, code: 'InvalidQuery' })
      await expect(provider.listEntries({ contentType: 'blogPost' })).rejects.toMatchObject({
        status: 429,
        code: 'RateLimitExceeded',
      })
    })

    it('keeps the start of a non-JSON error body', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => provider.getAsset?.('asset-1') ?? Promise.resolve())

      expect(error).toMatchObject({ status: 502, body: '<html>Bad gateway</html>' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-contentful',
        operation: 'getAsset',
        error: { name: 'ContentfulHttp502' },
      })
    })

    it('wraps a network failure', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'blogPost' }))

      expect(error).toBeInstanceOf(ContentfulApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-contentful',
        operation: 'listEntries',
        error: { name: 'ContentfulNetworkError' },
      })
    })

    it('reports a timeout distinctly', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() => provider.getEntry('entry-1'))

      expect(String(error)).toContain(`timed out after ${CONTENTFUL_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-contentful',
        operation: 'getEntry',
        error: { name: 'ContentfulTimeout' },
      })
    })

    it('throws when a 200 body is not a collection', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { sys: { type: 'Entry' }, fields: {} }))

      await expect(provider.getEntry('entry-1')).rejects.toThrow(/not a collection/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-contentful',
        operation: 'getEntry',
        error: { name: 'ContentfulInvalidResponse' },
      })
    })
  })

  describe('bonded through @molecule/api-cms', () => {
    it('serves the core read functions', async () => {
      setProvider(provider)
      mockFetch
        .mockResolvedValueOnce(collectionResponse([entryRaw], { Asset: [assetRaw] }))
        .mockResolvedValueOnce(collectionResponse([entryRaw]))
        .mockResolvedValueOnce(collectionResponse([entryRaw], undefined, 7))

      await expect(cmsGetEntryBySlug('blogPost', 'hello-world')).resolves.toMatchObject({
        fields: { heroImage: heroAsset },
      })
      await expect(cmsGetEntry('entry-1')).resolves.toMatchObject({ slug: 'hello-world' })
      await expect(cmsListEntries({ contentType: 'blogPost' })).resolves.toMatchObject({ total: 7 })
    })
  })
})
