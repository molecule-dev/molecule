/**
 * Tests for the Sanity CMS provider.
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
  cmsSanitySecretDefinitions,
  createProvider,
  provider,
  SANITY_ASSET_BATCH_SIZE,
  SANITY_MAX_GET_URL_LENGTH,
  SANITY_TIMEOUT_MS,
  SanityApiError,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const TOKEN = 'sk-test-sanity-token'
const PUBLISHED_ONLY = '!(_id in path("drafts.**")) && !(_id in path("versions.**"))'
const DEFAULT_ORDER = 'order(_updatedAt desc, _id asc)'
const CDN_ENDPOINT = 'https://abc123de.apicdn.sanity.io/v2025-01-01/data/query/production'
const LIVE_ENDPOINT = 'https://abc123de.api.sanity.io/v2025-01-01/data/query/production'

const postDoc = {
  _id: 'post-1',
  _type: 'post',
  _rev: 'rev-1',
  _createdAt: '2026-12-01T10:00:00Z',
  _updatedAt: '2026-12-02T10:00:00Z',
  title: 'Hello, world',
  slug: { _type: 'slug', current: 'hello-world' },
  language: 'en',
  publishedAt: '2026-12-02T09:00:00Z',
  author: { _type: 'reference', _ref: 'author-1' },
}

const imageAssetDoc = {
  _id: 'image-abc123-1200x630-png',
  url: 'https://cdn.sanity.io/images/abc123de/production/abc123-1200x630.png',
  title: null,
  originalFilename: 'hero.png',
  mimeType: 'image/png',
  size: 48213,
  width: 1200,
  height: 630,
}

const heroAsset = {
  id: 'image-abc123-1200x630-png',
  url: 'https://cdn.sanity.io/images/abc123de/production/abc123-1200x630.png',
  title: 'hero.png',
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
 * Builds Sanity's 200 answer for a query.
 * @param result - The query result.
 * @returns The response.
 */
const resultResponse = (result: unknown): Response =>
  jsonResponse(200, { ms: 3, query: 'ignored', result })

/**
 * Decodes one request the client made.
 * @param index - Which fetch call (0-based).
 * @returns The endpoint, GROQ text, perspective, `$` parameters, init and headers.
 */
const requestAt = (
  index: number,
): {
  endpoint: string
  query: string | null
  perspective: string | null
  params: Record<string, unknown>
  init: RequestInit
  headers: Headers
} => {
  const [input, init] = mockFetch.mock.calls[index] ?? []
  if (!init) throw new Error(`fetch call ${index} was made without init`)
  const url = new URL(String(input))
  const params: Record<string, unknown> = {}
  for (const [key, value] of url.searchParams) {
    if (key.startsWith('$')) params[key.slice(1)] = JSON.parse(value)
  }
  return {
    endpoint: `${url.origin}${url.pathname}`,
    query: url.searchParams.get('query'),
    perspective: url.searchParams.get('perspective'),
    params,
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

describe('@molecule/api-cms-sanity', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.SANITY_PROJECT_ID = 'abc123de'
    delete process.env.SANITY_DATASET
    delete process.env.SANITY_API_TOKEN
    delete process.env.SANITY_API_VERSION
    delete process.env.SANITY_BASE_URL
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    process.env = originalEnv
    vi.unstubAllGlobals()
  })

  describe('configuration', () => {
    it('throws a tagged 503 naming SANITY_PROJECT_ID when it is missing, without a request', async () => {
      delete process.env.SANITY_PROJECT_ID

      const error = await rejectionOf(() => provider.getEntryBySlug('post', 'hello-world'))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/SANITY_PROJECT_ID is not set/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a malformed project ID without echoing it or making a request', async () => {
      process.env.SANITY_PROJECT_ID = 'evil.example.com/x'

      const error = await rejectionOf(() => provider.getEntry('post-1'))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/SANITY_PROJECT_ID is invalid/)
      expect(String(error)).not.toContain('evil.example.com')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a malformed dataset', async () => {
      process.env.SANITY_DATASET = 'Prod/../x'

      await expect(provider.getEntry('post-1')).rejects.toThrow(/SANITY_DATASET is invalid/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a token that cannot be a header value, without echoing it', async () => {
      process.env.SANITY_API_TOKEN = 'sk-part one\nsk-part-two'

      const error = await rejectionOf(() => provider.getEntry('post-1'))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/SANITY_API_TOKEN is invalid/)
      expect(String(error)).not.toContain('sk-part')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('uses SANITY_DATASET and accepts an API version with a leading v', async () => {
      process.env.SANITY_DATASET = 'staging'
      process.env.SANITY_API_VERSION = 'v2024-06-01'
      mockFetch.mockResolvedValueOnce(resultResponse(null))

      await provider.getEntry('post-1')

      expect(requestAt(0).endpoint).toBe(
        'https://abc123de.apicdn.sanity.io/v2024-06-01/data/query/staging',
      )
    })

    it('accepts the experimental API version X', async () => {
      process.env.SANITY_API_VERSION = 'X'
      mockFetch.mockResolvedValueOnce(resultResponse(null))

      await provider.getEntry('post-1')

      expect(requestAt(0).endpoint).toBe(
        'https://abc123de.apicdn.sanity.io/vX/data/query/production',
      )
    })

    it.each(['2019-05-28', '2025-13-45', 'latest', '1'])(
      'rejects API version %s (malformed or older than perspectives)',
      async (version) => {
        process.env.SANITY_API_VERSION = version

        await expect(provider.getEntry('post-1')).rejects.toThrow(/SANITY_API_VERSION is invalid/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('reads the environment on each call, not at import time', async () => {
      delete process.env.SANITY_PROJECT_ID
      await expect(provider.getEntry('post-1')).rejects.toThrow(/SANITY_PROJECT_ID/)

      process.env.SANITY_PROJECT_ID = 'late1234'
      mockFetch.mockResolvedValueOnce(resultResponse(null))
      await provider.getEntry('post-1')

      expect(requestAt(0).endpoint).toBe(
        'https://late1234.apicdn.sanity.io/v2025-01-01/data/query/production',
      )
    })

    it('sends published and preview reads to SANITY_BASE_URL, trimming a trailing slash', async () => {
      process.env.SANITY_BASE_URL = 'https://sanity-proxy.internal.example/'
      process.env.SANITY_API_TOKEN = TOKEN
      mockFetch.mockImplementation(async () => resultResponse(null))

      await provider.getEntry('post-1')
      await provider.getEntry('post-1', { preview: true })

      expect(requestAt(0).endpoint).toBe(
        'https://sanity-proxy.internal.example/v2025-01-01/data/query/production',
      )
      expect(requestAt(1).endpoint).toBe(
        'https://sanity-proxy.internal.example/v2025-01-01/data/query/production',
      )
    })

    it('allows an http SANITY_BASE_URL only for a loopback test double', async () => {
      process.env.SANITY_BASE_URL = 'http://localhost:4010'
      mockFetch.mockResolvedValueOnce(resultResponse(null))
      await provider.getEntry('post-1')
      expect(requestAt(0).endpoint).toBe('http://localhost:4010/v2025-01-01/data/query/production')

      process.env.SANITY_BASE_URL = 'http://sanity-proxy.example.com'
      await expect(provider.getEntry('post-1')).rejects.toThrow(/SANITY_BASE_URL is invalid/)
    })

    it.each(['not a url', 'https://proxy.example.com/?a=1', 'https://proxy.example.com/#x'])(
      'rejects SANITY_BASE_URL %s',
      async (value) => {
        process.env.SANITY_BASE_URL = value

        await expect(provider.getEntry('post-1')).rejects.toThrow(/SANITY_BASE_URL is invalid/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('registers every secret definition with the secrets registry', () => {
      expect(cmsSanitySecretDefinitions.map((definition) => definition.key)).toEqual([
        'SANITY_PROJECT_ID',
        'SANITY_DATASET',
        'SANITY_API_TOKEN',
        'SANITY_API_VERSION',
        'SANITY_BASE_URL',
      ])
      expect(getSecretDefinition('SANITY_PROJECT_ID')?.required).toBe(true)
      expect(getSecretDefinition('SANITY_DATASET')?.default).toBe('production')
      expect(getSecretDefinition('SANITY_API_TOKEN')?.required).toBe(false)
      expect(getSecretDefinition('SANITY_API_VERSION')?.default).toBe('2025-01-01')
    })
  })

  describe('published reads', () => {
    it('getEntryBySlug sends a parameterized GROQ query to the API CDN with the published perspective', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse(postDoc))

      await provider.getEntryBySlug('post', 'hello-world')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const request = requestAt(0)
      expect(request.endpoint).toBe(CDN_ENDPOINT)
      expect(request.perspective).toBe('published')
      expect(request.query).toBe(
        `*[_type == $type && slug.current == $slug && ${PUBLISHED_ONLY}] | ${DEFAULT_ORDER} [0]`,
      )
      expect(request.params).toEqual({ type: 'post', slug: 'hello-world' })
      expect(request.init.method).toBe('GET')
      expect(request.init.redirect).toBe('error')
      expect(request.init.signal).toBeInstanceOf(AbortSignal)
      expect(request.headers.get('accept')).toBe('application/json')
      expect(request.headers.has('authorization')).toBe(false)
    })

    it('sends SANITY_API_TOKEN as a Bearer header and still reads published content from the CDN', async () => {
      process.env.SANITY_API_TOKEN = TOKEN
      mockFetch.mockResolvedValueOnce(resultResponse(postDoc))

      await provider.getEntryBySlug('post', 'hello-world')

      const request = requestAt(0)
      expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      expect(request.endpoint).toBe(CDN_ENDPOINT)
      expect(request.perspective).toBe('published')
      expect(String(mockFetch.mock.calls[0]?.[0])).not.toContain(TOKEN)
    })

    it('maps a document to a CmsEntry, keeping content keys and dropping system keys', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse(postDoc))

      const entry = await provider.getEntryBySlug('post', 'hello-world')

      expect(entry).toEqual({
        id: 'post-1',
        contentType: 'post',
        slug: 'hello-world',
        locale: 'en',
        fields: {
          title: 'Hello, world',
          slug: { _type: 'slug', current: 'hello-world' },
          language: 'en',
          publishedAt: '2026-12-02T09:00:00Z',
          author: { _type: 'reference', _ref: 'author-1' },
        },
        createdAt: '2026-12-01T10:00:00Z',
        updatedAt: '2026-12-02T10:00:00Z',
        publishedAt: '2026-12-02T09:00:00Z',
      })
    })

    it('omits optional entry properties the document does not have', async () => {
      mockFetch.mockResolvedValueOnce(
        resultResponse({ _id: 'page-1', _type: 'page', heading: 'Hi' }),
      )

      await expect(provider.getEntry('page-1')).resolves.toEqual({
        id: 'page-1',
        contentType: 'page',
        fields: { heading: 'Hi' },
      })
    })

    it('resolves null when no document matches', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse(null))

      await expect(provider.getEntryBySlug('post', 'missing')).resolves.toBeNull()
    })

    it('keeps a hostile slug as data: the GROQ text never changes', async () => {
      const hostile = '"] | *[_type == "secret"][0] | {"x": "'
      mockFetch.mockResolvedValueOnce(resultResponse(null))

      await provider.getEntryBySlug('post', hostile)

      const request = requestAt(0)
      expect(request.query).toBe(
        `*[_type == $type && slug.current == $slug && ${PUBLISHED_ONLY}] | ${DEFAULT_ORDER} [0]`,
      )
      expect(request.query).not.toContain('secret')
      expect(request.params.slug).toBe(hostile)
    })

    it('resolves null for an empty id or slug without a request', async () => {
      await expect(provider.getEntry('')).resolves.toBeNull()
      await expect(provider.getEntry('   ')).resolves.toBeNull()
      await expect(provider.getEntryBySlug('post', '')).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an empty content type or locale before any request', async () => {
      await expect(provider.getEntryBySlug('', 'hello-world')).rejects.toThrow(TypeError)
      await expect(provider.getEntry('post-1', { contentType: '' })).rejects.toThrow(
        /contentType must be a non-empty string/,
      )
      await expect(provider.getEntry('post-1', { locale: '' })).rejects.toThrow(
        /locale must be a non-empty string/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('getEntry matches the id and, when given, the content type and locale', async () => {
      mockFetch.mockImplementation(async () => resultResponse(null))

      await provider.getEntry('post-1')
      await provider.getEntry('post-1', { contentType: 'post', locale: 'de' })

      expect(requestAt(0).query).toBe(`*[_id == $id && ${PUBLISHED_ONLY}] | ${DEFAULT_ORDER} [0]`)
      expect(requestAt(0).params).toEqual({ id: 'post-1' })
      expect(requestAt(1).query).toBe(
        `*[_type == $type && _id == $id && language == $locale && ${PUBLISHED_ONLY}] | ${DEFAULT_ORDER} [0]`,
      )
      expect(requestAt(1).params).toEqual({ type: 'post', id: 'post-1', locale: 'de' })
    })

    it('treats a non-boolean preview flag as a published read', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse(null))

      await provider.getEntry('post-1', { preview: 'true' as unknown as boolean })

      expect(requestAt(0).perspective).toBe('published')
      expect(requestAt(0).endpoint).toBe(CDN_ENDPOINT)
    })
  })

  describe('preview reads', () => {
    it('needs SANITY_API_TOKEN and throws a tagged 503 instead of returning published content', async () => {
      const error = await rejectionOf(() => provider.getEntry('post-1', { preview: true }))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toMatch(/SANITY_API_TOKEN is not set/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads drafts from the live API with a drafts perspective and no published-only term', async () => {
      process.env.SANITY_API_TOKEN = TOKEN
      mockFetch.mockResolvedValueOnce(
        resultResponse({ ...postDoc, _originalId: 'drafts.post-1', title: 'Draft title' }),
      )

      const entry = await provider.getEntryBySlug('post', 'hello-world', { preview: true })

      const request = requestAt(0)
      expect(request.endpoint).toBe(LIVE_ENDPOINT)
      // The default API version (2025-01-01) predates the 2025-02-19 rename to `drafts`.
      expect(request.perspective).toBe('previewDrafts')
      expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      expect(request.query).toBe(
        `*[_type == $type && slug.current == $slug] | ${DEFAULT_ORDER} [0]`,
      )
      expect(entry?.id).toBe('post-1')
      expect(entry?.fields).not.toHaveProperty('_originalId')
      expect(entry?.fields.title).toBe('Draft title')
    })

    it('uses the previewDrafts perspective for API versions before 2025-02-19', async () => {
      process.env.SANITY_API_TOKEN = TOKEN
      process.env.SANITY_API_VERSION = '2025-02-18'
      mockFetch.mockResolvedValueOnce(resultResponse(null))

      await provider.getEntry('post-1', { preview: true })

      expect(requestAt(0).perspective).toBe('previewDrafts')
    })

    it('uses the drafts perspective from API version 2025-02-19 on', async () => {
      process.env.SANITY_API_TOKEN = TOKEN
      process.env.SANITY_API_VERSION = '2025-02-19'
      mockFetch.mockResolvedValueOnce(resultResponse(null))

      await provider.getEntry('post-1', { preview: true })

      expect(requestAt(0).perspective).toBe('drafts')
    })
  })

  describe('listEntries', () => {
    it('sends filters as typed $filter_<n> parameters with order, slice and total in one query', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse({ items: [postDoc], total: 31 }))

      const page = await provider.listEntries({
        contentType: 'post',
        locale: 'en',
        filters: { 'category.slug.current': 'news', featured: true, rating: 5 },
        orderBy: { field: 'publishedAt', direction: 'desc' },
        limit: 10,
        offset: 20,
      })

      const filter =
        '_type == $type && language == $locale && category.slug.current == $filter_0 && ' +
        `featured == $filter_1 && rating == $filter_2 && ${PUBLISHED_ONLY}`
      const request = requestAt(0)
      expect(request.query).toBe(
        `{"items": *[${filter}] | order(publishedAt desc, _id asc) [20...30], "total": count(*[${filter}])}`,
      )
      expect(request.params).toEqual({
        type: 'post',
        locale: 'en',
        filter_0: 'news',
        filter_1: true,
        filter_2: 5,
      })
      expect(page.total).toBe(31)
      expect(page.limit).toBe(10)
      expect(page.offset).toBe(20)
      expect(page.items).toHaveLength(1)
      expect(page.items[0]?.slug).toBe('hello-world')
    })

    it('defaults to 100 entries from offset 0, most recently updated first', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse({ items: [], total: 0 }))

      const page = await provider.listEntries({ contentType: 'post' })

      expect(requestAt(0).query).toBe(
        `{"items": *[_type == $type && ${PUBLISHED_ONLY}] | ${DEFAULT_ORDER} [0...100], ` +
          `"total": count(*[_type == $type && ${PUBLISHED_ONLY}])}`,
      )
      expect(page).toEqual({ items: [], total: 0, limit: 100, offset: 0 })
    })

    it('accepts limit 0 to count without fetching entries', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse({ items: [], total: 12 }))

      const page = await provider.listEntries({ contentType: 'post', limit: 0, offset: 5 })

      expect(requestAt(0).query).toContain('[5...5]')
      expect(page.total).toBe(12)
    })

    it.each([
      'title) || true || (x',
      'title == "x"] | *[true',
      'a-b',
      '1abc',
      'in',
      'slug.match',
      '',
      'a..b',
    ])('rejects filter key %j before any request', async (key) => {
      const error = await rejectionOf(() =>
        provider.listEntries({ contentType: 'post', filters: { [key]: 'x' } }),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect(String(error)).toMatch(/filters key must be a field name/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([[{ nested: true }], [null], [Number.NaN], [Number.POSITIVE_INFINITY], [['a']]])(
      'rejects filter value %j',
      async (value) => {
        await expect(
          provider.listEntries({
            contentType: 'post',
            filters: { title: value as unknown as string },
          }),
        ).rejects.toThrow(/filters\.title must be a string, a finite number or a boolean/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('rejects filters that are not an object', async () => {
      await expect(
        provider.listEntries({
          contentType: 'post',
          filters: ['title'] as unknown as Record<string, string>,
        }),
      ).rejects.toThrow(/filters must be an object/)
    })

    it('rejects an invalid orderBy field or direction', async () => {
      await expect(
        provider.listEntries({
          contentType: 'post',
          orderBy: { field: 'x) | ', direction: 'asc' },
        }),
      ).rejects.toThrow(/orderBy\.field must be a field name/)
      await expect(
        provider.listEntries({
          contentType: 'post',
          orderBy: { field: 'title', direction: 'up' as 'asc' },
        }),
      ).rejects.toThrow(/orderBy\.direction must be 'asc' or 'desc'/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([[-1], [1001], [1.5], [Number.NaN]])('rejects limit %s', async (limit) => {
      await expect(provider.listEntries({ contentType: 'post', limit })).rejects.toThrow(RangeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([[-1], [0.5], [Number.MAX_SAFE_INTEGER]])('rejects offset %s', async (offset) => {
      await expect(provider.listEntries({ contentType: 'post', offset })).rejects.toThrow(
        /offset must be a whole number/,
      )
    })

    it('rejects a missing content type', async () => {
      await expect(provider.listEntries({} as unknown as { contentType: string })).rejects.toThrow(
        /contentType must be a non-empty string/,
      )
    })

    it('throws SanityApiError when the result has no items or total', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse({ items: 'nope' }))

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'post' }))

      expect(error).toBeInstanceOf(SanityApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-sanity',
        operation: 'listEntries',
        error: { name: 'SanityInvalidResponse' },
      })
    })

    it('throws SanityApiError when an item is not a document', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse({ items: [{ title: 'no id' }], total: 1 }))

      await expect(provider.listEntries({ contentType: 'post' })).rejects.toThrow(/not a document/)
    })
  })

  describe('asset references', () => {
    it('replaces image and file asset references with CmsAssets and keeps document references', async () => {
      mockFetch
        .mockResolvedValueOnce(
          resultResponse({
            ...postDoc,
            mainImage: {
              _type: 'image',
              alt: 'Hero',
              asset: { _type: 'reference', _ref: 'image-abc123-1200x630-png' },
            },
            gallery: [
              { _type: 'image', asset: { _type: 'reference', _ref: 'image-gone-10x10-jpg' } },
            ],
          }),
        )
        .mockResolvedValueOnce(resultResponse([imageAssetDoc]))

      const entry = await provider.getEntry('post-1')

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const lookup = requestAt(1)
      expect(lookup.endpoint).toBe(CDN_ENDPOINT)
      expect(lookup.perspective).toBe('published')
      expect(lookup.query).toBe(
        '*[_id in $ids && _type in ["sanity.imageAsset", "sanity.fileAsset"]]' +
          '{_id, url, title, originalFilename, mimeType, size, "width": metadata.dimensions.width, "height": metadata.dimensions.height}',
      )
      expect(lookup.params).toEqual({ ids: ['image-abc123-1200x630-png', 'image-gone-10x10-jpg'] })
      expect(entry?.fields.mainImage).toEqual({ _type: 'image', alt: 'Hero', asset: heroAsset })
      // An asset the lookup did not return keeps its reference shape.
      expect(entry?.fields.gallery).toEqual([
        { _type: 'image', asset: { _type: 'reference', _ref: 'image-gone-10x10-jpg' } },
      ])
      // A reference to another document is never resolved.
      expect(entry?.fields.author).toEqual({ _type: 'reference', _ref: 'author-1' })
    })

    it('makes no lookup when the fields hold no asset reference', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse(postDoc))

      await provider.getEntry('post-1')

      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('looks up the deduplicated assets of a whole page in one query', async () => {
      const withImage = (id: string, ref: string): Record<string, unknown> => ({
        ...postDoc,
        _id: id,
        mainImage: { _type: 'image', asset: { _type: 'reference', _ref: ref } },
      })
      mockFetch
        .mockResolvedValueOnce(
          resultResponse({
            items: [
              withImage('p1', 'image-abc123-1200x630-png'),
              withImage('p2', 'image-abc123-1200x630-png'),
              withImage('p3', 'file-def456-pdf'),
            ],
            total: 3,
          }),
        )
        .mockResolvedValueOnce(
          resultResponse([
            imageAssetDoc,
            {
              _id: 'file-def456-pdf',
              url: 'https://cdn.sanity.io/files/x/y/def456.pdf',
              title: 'Spec',
            },
          ]),
        )

      const page = await provider.listEntries({ contentType: 'post' })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(1).params).toEqual({ ids: ['image-abc123-1200x630-png', 'file-def456-pdf'] })
      expect(page.items.map((item) => item.fields.mainImage)).toEqual([
        { _type: 'image', asset: heroAsset },
        { _type: 'image', asset: heroAsset },
        {
          _type: 'image',
          asset: {
            id: 'file-def456-pdf',
            url: 'https://cdn.sanity.io/files/x/y/def456.pdf',
            title: 'Spec',
          },
        },
      ])
    })

    it(`batches asset lookups ${SANITY_ASSET_BATCH_SIZE} IDs at a time`, async () => {
      const refs = Array.from({ length: SANITY_ASSET_BATCH_SIZE + 1 }, (_, index) => ({
        _type: 'reference',
        _ref: `image-hash${index}-10x10-png`,
      }))
      mockFetch.mockResolvedValueOnce(resultResponse({ ...postDoc, images: refs }))
      mockFetch.mockImplementation(async () => resultResponse([]))

      await provider.getEntry('post-1')

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect((requestAt(1).params.ids as string[]).length).toBe(SANITY_ASSET_BATCH_SIZE)
      expect((requestAt(2).params.ids as string[]).length).toBe(1)
    })

    it('throws SanityApiError when an asset lookup result is not an array', async () => {
      mockFetch
        .mockResolvedValueOnce(
          resultResponse({
            ...postDoc,
            mainImage: {
              _type: 'image',
              asset: { _type: 'reference', _ref: 'image-abc123-1200x630-png' },
            },
          }),
        )
        .mockResolvedValueOnce(resultResponse({ not: 'an array' }))

      await expect(provider.getEntry('post-1')).rejects.toThrow(
        /non-array result for an asset lookup/,
      )
    })
  })

  describe('getAsset', () => {
    it('maps an asset document, falling back to the original file name for the title', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse([imageAssetDoc]))

      const asset = await provider.getAsset?.('image-abc123-1200x630-png')

      expect(asset).toEqual(heroAsset)
      expect(requestAt(0).params).toEqual({ ids: ['image-abc123-1200x630-png'] })
    })

    it('prefers the asset title when it has one', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse([{ ...imageAssetDoc, title: 'Hero image' }]))

      await expect(provider.getAsset?.('image-abc123-1200x630-png')).resolves.toMatchObject({
        title: 'Hero image',
      })
    })

    it('resolves null for a missing asset, and for an empty id without a request', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse([]))

      await expect(provider.getAsset?.('image-missing-1x1-png')).resolves.toBeNull()
      await expect(provider.getAsset?.('')).resolves.toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('skips an asset document without a URL', async () => {
      mockFetch.mockResolvedValueOnce(resultResponse([{ _id: 'image-x-1x1-png' }]))

      await expect(provider.getAsset?.('image-x-1x1-png')).resolves.toBeNull()
    })
  })

  describe('failures', () => {
    it('throws an untagged SanityApiError for a 401 and reports it without the token', async () => {
      process.env.SANITY_API_TOKEN = TOKEN
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, {
          error: 'Unauthorized',
          message: 'Session not found',
          statusCode: 401,
        }),
      )

      const error = await rejectionOf(() => provider.getEntry('post-1'))

      expect(error).toBeInstanceOf(SanityApiError)
      expect(error).toMatchObject({ status: 401, code: 'Unauthorized', name: 'SanityApiError' })
      expect(String(error)).toMatch(/Sanity API error 401 \(Unauthorized\): Session not found/)
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-sanity',
        operation: 'getEntry',
        error: { name: 'SanityHttp401' },
        detail: 'Unauthorized',
      })
      expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain(TOKEN)
    })

    it("reads a query error's type and description", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          error: { type: 'queryParseError', description: 'unexpected token', start: 1, end: 2 },
        }),
      )

      const error = await rejectionOf(() => provider.listEntries({ contentType: 'post' }))

      expect(error).toMatchObject({ status: 400, code: 'queryParseError' })
      expect(String(error)).toMatch(/400 \(queryParseError\): unexpected token/)
    })

    it('keeps the start of a non-JSON error body', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => provider.getEntry('post-1'))

      expect(error).toMatchObject({ status: 502, body: '<html>Bad gateway</html>' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-sanity',
        operation: 'getEntry',
        error: { name: 'SanityHttp502' },
      })
    })

    it('wraps a network failure', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => provider.getEntryBySlug('post', 'hello-world'))

      expect(error).toBeInstanceOf(SanityApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-sanity',
        operation: 'getEntryBySlug',
        error: { name: 'SanityNetworkError' },
      })
    })

    it('reports a timeout distinctly', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() => provider.getEntry('post-1'))

      expect(String(error)).toContain(`timed out after ${SANITY_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-sanity',
        operation: 'getEntry',
        error: { name: 'SanityTimeout' },
      })
    })

    it('throws when a 200 body is not a query result', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ms: 1 }))

      await expect(provider.getEntry('post-1')).rejects.toThrow(/not a query result/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'cms-sanity',
        operation: 'getEntry',
        error: { name: 'SanityInvalidResponse' },
      })
    })
  })

  describe('long queries', () => {
    it(`POSTs the query and parameters as JSON when the GET URL would exceed ${SANITY_MAX_GET_URL_LENGTH} characters`, async () => {
      process.env.SANITY_API_TOKEN = TOKEN
      const longValue = 'x'.repeat(SANITY_MAX_GET_URL_LENGTH)
      mockFetch.mockResolvedValueOnce(resultResponse({ items: [], total: 0 }))

      await provider.listEntries({ contentType: 'post', filters: { title: longValue } })

      const [input, init] = mockFetch.mock.calls[0] ?? []
      const url = new URL(String(input))
      expect(`${url.origin}${url.pathname}`).toBe(CDN_ENDPOINT)
      expect([...url.searchParams.keys()]).toEqual(['perspective'])
      expect(url.searchParams.get('perspective')).toBe('published')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      const headers = new Headers(init?.headers)
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
      const body = JSON.parse(String(init?.body)) as {
        query: string
        params: Record<string, unknown>
      }
      expect(body.params).toEqual({ type: 'post', filter_0: longValue })
      expect(body.query).toContain('title == $filter_0')
      expect(body.query).not.toContain(longValue)
    })
  })

  describe('createProvider options', () => {
    it('reads slugs and locales from the configured fields', async () => {
      const custom = createProvider({ slugField: 'path', localeField: 'i18n.lang' })
      mockFetch.mockResolvedValueOnce(
        resultResponse({ _id: 'doc-1', _type: 'page', path: '/about', i18n: { lang: 'fr' } }),
      )

      const entry = await custom.getEntryBySlug('page', '/about', { locale: 'fr' })

      expect(requestAt(0).query).toBe(
        `*[_type == $type && path == $slug && i18n.lang == $locale && ${PUBLISHED_ONLY}] | ${DEFAULT_ORDER} [0]`,
      )
      expect(entry).toMatchObject({ slug: '/about', locale: 'fr' })
    })

    it.each(['slug.current]', 'x == 1', 'in'])('rejects slugField %j at creation', (slugField) => {
      expect(() => createProvider({ slugField })).toThrow(/slugField must be a field name/)
    })

    it('rejects an invalid localeField at creation', () => {
      expect(() => createProvider({ localeField: 'lang-code' })).toThrow(
        /localeField must be a field name/,
      )
    })
  })

  describe('bonded through @molecule/api-cms', () => {
    it('serves the core read functions', async () => {
      setProvider(provider)
      mockFetch
        .mockResolvedValueOnce(resultResponse(postDoc))
        .mockResolvedValueOnce(resultResponse(postDoc))
        .mockResolvedValueOnce(resultResponse({ items: [postDoc], total: 1 }))

      await expect(cmsGetEntryBySlug('post', 'hello-world')).resolves.toMatchObject({
        id: 'post-1',
      })
      await expect(cmsGetEntry('post-1')).resolves.toMatchObject({ slug: 'hello-world' })
      await expect(cmsListEntries({ contentType: 'post' })).resolves.toMatchObject({ total: 1 })
    })
  })
})
