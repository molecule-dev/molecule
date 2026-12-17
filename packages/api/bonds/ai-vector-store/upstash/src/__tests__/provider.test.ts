import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mock setup — vi.hoisted ensures these exist before vi.mock factories run
// ---------------------------------------------------------------------------

const { mockTrackBondFailure } = vi.hoisted(() => ({ mockTrackBondFailure: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

import type { AIVectorStoreProvider } from '@molecule/api-ai-vector-store'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  UPSTASH_VECTOR_BOND_ID,
  UPSTASH_VECTOR_TOKEN_ENV,
  UPSTASH_VECTOR_URL_ENV,
  UpstashVectorApiError,
} from '../client.js'
import * as barrel from '../index.js'
import {
  createProvider,
  provider as defaultProvider,
  UPSTASH_VECTOR_DEFAULT_NAMESPACE_PREFIX,
} from '../provider.js'
import { aiVectorStoreUpstashSecretDefinitions } from '../secrets.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const INDEX_URL = 'https://test-index-12345-us1-vector.upstash.io'
const TOKEN = 'test-token'

const mockFetch = vi.fn<typeof fetch>()

/**
 * Builds a JSON response.
 * @param body - JSON body.
 * @param status - HTTP status.
 * @returns A fetch Response.
 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * Queues one JSON response for the next fetch call.
 * @param body - JSON body.
 * @param status - HTTP status.
 */
function respond(body: unknown, status = 200): void {
  mockFetch.mockResolvedValueOnce(jsonResponse(body, status))
}

/**
 * Returns the URL, init and parsed JSON body of the nth fetch call.
 * @param index - Zero-based call index.
 * @returns The request parts.
 */
function request(index = 0): { url: string; init: RequestInit; body: unknown } {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [url, init = {}] = call
  return {
    url: String(url),
    init,
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  }
}

/**
 * Info result for a dense 1536-dimension cosine index.
 * @param overrides - Fields to replace.
 * @returns A `GET /info` response body.
 */
function infoBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    result: {
      vectorCount: 0,
      pendingVectorCount: 0,
      indexSize: 0,
      dimension: 1536,
      similarityFunction: 'COSINE',
      indexType: 'DENSE',
      namespaces: { '': { vectorCount: 0, pendingVectorCount: 0 } },
      ...overrides,
    },
  }
}

let store: AIVectorStoreProvider

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv(UPSTASH_VECTOR_URL_ENV, INDEX_URL)
  vi.stubEnv(UPSTASH_VECTOR_TOKEN_ENV, TOKEN)
  store = createProvider()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// ---------------------------------------------------------------------------
// Exports & secrets
// ---------------------------------------------------------------------------

describe('exports', () => {
  it('exposes a provider implementing the full AIVectorStoreProvider interface', () => {
    expect(defaultProvider.name).toBe('upstash')
    for (const method of [
      'createCollection',
      'deleteCollection',
      'listCollections',
      'upsert',
      'query',
      'fetch',
      'delete',
    ] as const) {
      expect(typeof defaultProvider[method]).toBe('function')
    }
  })

  it('re-exports the public API from the barrel', () => {
    expect(barrel.provider).toBe(defaultProvider)
    expect(barrel.createProvider).toBe(createProvider)
    expect(barrel.UpstashVectorApiError).toBe(UpstashVectorApiError)
    expect(barrel.aiVectorStoreUpstashSecretDefinitions).toBe(aiVectorStoreUpstashSecretDefinitions)
    expect(barrel.UPSTASH_VECTOR_URL_ENV).toBe('UPSTASH_VECTOR_REST_URL')
    expect(barrel.UPSTASH_VECTOR_TOKEN_ENV).toBe('UPSTASH_VECTOR_REST_TOKEN')
    expect(barrel.UPSTASH_VECTOR_DEFAULT_NAMESPACE_PREFIX).toBe('mol-')
    expect(barrel.UPSTASH_VECTOR_BOND_ID).toBe('ai-vector-store-upstash')
  })

  it('creating a provider reads no secrets and makes no request', () => {
    vi.unstubAllEnvs()
    vi.stubEnv(UPSTASH_VECTOR_URL_ENV, '')
    vi.stubEnv(UPSTASH_VECTOR_TOKEN_ENV, '')
    expect(() => createProvider()).not.toThrow()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('secrets', () => {
  it('defines both required secrets in the fleet format', () => {
    expect(aiVectorStoreUpstashSecretDefinitions.map((d) => d.key)).toEqual([
      'UPSTASH_VECTOR_REST_URL',
      'UPSTASH_VECTOR_REST_TOKEN',
    ])
    for (const definition of aiVectorStoreUpstashSecretDefinitions) {
      expect(definition.required).toBe(true)
      expect(definition.description).toMatch(/^Upstash Vector REST (URL|token) — \S/)
      expect(definition.helpUrl).toBe('https://console.upstash.com/vector')
      expect(definition.example).toBeTruthy()
    }
  })

  it('registers the definitions with the secrets registry at import time', () => {
    expect(getSecretDefinition('UPSTASH_VECTOR_REST_URL')).toEqual(
      aiVectorStoreUpstashSecretDefinitions[0],
    )
    expect(getSecretDefinition('UPSTASH_VECTOR_REST_TOKEN')).toEqual(
      aiVectorStoreUpstashSecretDefinitions[1],
    )
  })
})

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

describe('configuration', () => {
  it('sends the bearer token, JSON content type and redirect: error', async () => {
    respond({ result: 'Success' })

    await store.upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1, 0] }] })

    const { init } = request()
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    })
  })

  it('throws configNotConfiguredError when UPSTASH_VECTOR_REST_URL is missing', async () => {
    vi.stubEnv(UPSTASH_VECTOR_URL_ENV, '')

    const error = await store.listCollections().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('UPSTASH_VECTOR_REST_URL is not set')
    expect((error as Error).message).toContain('https://console.upstash.com/vector')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('throws configNotConfiguredError when UPSTASH_VECTOR_REST_TOKEN is missing', async () => {
    vi.stubEnv(UPSTASH_VECTOR_TOKEN_ENV, '')

    await expect(store.query({ collection: 'docs', embedding: [1] })).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringContaining('UPSTASH_VECTOR_REST_TOKEN is not set'),
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('reads the environment lazily on each request, not at construction', async () => {
    vi.stubEnv(UPSTASH_VECTOR_URL_ENV, '')
    vi.stubEnv(UPSTASH_VECTOR_TOKEN_ENV, '')
    const lazy = createProvider()
    await expect(lazy.listCollections()).rejects.toMatchObject({ statusCode: 503 })

    vi.stubEnv(UPSTASH_VECTOR_URL_ENV, 'https://late-index-us1-vector.upstash.io')
    vi.stubEnv(UPSTASH_VECTOR_TOKEN_ENV, 'late-token')
    respond({ result: [''] })
    await lazy.listCollections()

    expect(request().url).toBe('https://late-index-us1-vector.upstash.io/list-namespaces')
    expect(request().init.headers).toEqual({ Authorization: 'Bearer late-token' })
  })

  it('honors a base URL override (proxy or test server) and trims trailing slashes', async () => {
    vi.stubEnv(UPSTASH_VECTOR_URL_ENV, 'http://localhost:8787/upstash///')
    respond({ result: [] })

    await store.listCollections()

    expect(request().url).toBe('http://localhost:8787/upstash/list-namespaces')
  })

  it('prefers explicit url/token config over the environment', async () => {
    const configured = createProvider({
      url: 'https://explicit-index-eu1-vector.upstash.io',
      token: 'explicit-token',
    })
    respond({ result: [] })

    await configured.listCollections()

    expect(request().url).toBe('https://explicit-index-eu1-vector.upstash.io/list-namespaces')
    expect(request().init.headers).toEqual({ Authorization: 'Bearer explicit-token' })
  })

  it('rejects a REST URL without an http(s) scheme before any request', async () => {
    vi.stubEnv(UPSTASH_VECTOR_URL_ENV, 'test-index-us1-vector.upstash.io')

    await expect(store.listCollections()).rejects.toThrow(TypeError)
    await expect(store.listCollections()).rejects.toThrow(/must be the index's full REST URL/)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// createCollection()
// ---------------------------------------------------------------------------

describe('createCollection()', () => {
  it('checks the index with GET /info and accepts a matching dimension', async () => {
    respond(infoBody())

    await expect(store.createCollection({ name: 'docs', dimension: 1536 })).resolves.toBe(undefined)

    const { url, init, body } = request()
    expect(url).toBe(`${INDEX_URL}/info`)
    expect(init.method).toBe('GET')
    expect(init.headers).toEqual({ Authorization: `Bearer ${TOKEN}` })
    expect(body).toBeUndefined()
  })

  it('is idempotent: repeating the same call succeeds', async () => {
    respond(infoBody())
    respond(infoBody())

    await store.createCollection({ name: 'docs', dimension: 1536, metric: 'cosine' })
    await store.createCollection({ name: 'docs', dimension: 1536, metric: 'cosine' })

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('throws on a dimension conflict with the index, naming both dimensions', async () => {
    respond(infoBody({ dimension: 768 }))

    await expect(store.createCollection({ name: 'docs', dimension: 1536 })).rejects.toThrow(
      /dimension 1536: the Upstash Vector index has dimension 768/,
    )
  })

  it('throws when an explicitly requested metric differs from the index', async () => {
    respond(infoBody({ similarityFunction: 'COSINE' }))

    await expect(
      store.createCollection({ name: 'docs', dimension: 1536, metric: 'euclidean' }),
    ).rejects.toThrow(/metric "euclidean": the Upstash Vector index uses COSINE.*EUCLIDEAN/)
  })

  it('maps DOT_PRODUCT to inner_product', async () => {
    respond(infoBody({ similarityFunction: 'DOT_PRODUCT' }))

    await expect(
      store.createCollection({ name: 'docs', dimension: 1536, metric: 'inner_product' }),
    ).resolves.toBe(undefined)
  })

  it('accepts the index metric when none is passed', async () => {
    respond(infoBody({ similarityFunction: 'EUCLIDEAN' }))

    await expect(store.createCollection({ name: 'docs', dimension: 1536 })).resolves.toBe(undefined)
  })

  it('does not block on a similarity function it does not know', async () => {
    respond(infoBody({ similarityFunction: 'FUTURE_METRIC' }))

    await expect(
      store.createCollection({ name: 'docs', dimension: 1536, metric: 'cosine' }),
    ).resolves.toBe(undefined)
  })

  it('refuses a sparse-only index', async () => {
    respond(infoBody({ indexType: 'SPARSE', dimension: 0 }))

    await expect(store.createCollection({ name: 'docs', dimension: 1536 })).rejects.toThrow(
      /SPARSE-only/,
    )
  })

  it('rejects a non-positive or fractional dimension without a request', async () => {
    await expect(store.createCollection({ name: 'docs', dimension: 0 })).rejects.toThrow(TypeError)
    await expect(store.createCollection({ name: 'docs', dimension: 1.5 })).rejects.toThrow(
      TypeError,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('lists a created collection before its first upsert', async () => {
    respond(infoBody())
    respond({ result: [''] })

    await store.createCollection({ name: 'docs', dimension: 1536 })

    await expect(store.listCollections()).resolves.toEqual(['docs'])
  })

  it('treats an info body with the wrong shape as an invalid response', async () => {
    respond({ result: { dimension: '1536' } })

    await expect(store.createCollection({ name: 'docs', dimension: 1536 })).rejects.toThrow(
      UpstashVectorApiError,
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'createCollection',
      error: { name: 'UpstashVectorInvalidResponse' },
    })
  })
})

// ---------------------------------------------------------------------------
// deleteCollection()
// ---------------------------------------------------------------------------

describe('deleteCollection()', () => {
  it('deletes the namespace with DELETE /delete-namespace/{namespace}', async () => {
    respond({ result: ['', 'mol-docs'] })
    respond({ result: 'Success' })

    await store.deleteCollection('docs')

    expect(request(0).url).toBe(`${INDEX_URL}/list-namespaces`)
    expect(request(0).init.method).toBe('GET')
    const { url, init, body } = request(1)
    expect(url).toBe(`${INDEX_URL}/delete-namespace/mol-docs`)
    expect(init.method).toBe('DELETE')
    expect(body).toBeUndefined()
  })

  it('is a no-op for a namespace that does not exist', async () => {
    respond({ result: [''] })

    await store.deleteCollection('never-written')

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('forgets a collection created in this process', async () => {
    respond(infoBody())
    respond({ result: [''] })
    respond({ result: [''] })

    await store.createCollection({ name: 'docs', dimension: 1536 })
    await store.deleteCollection('docs')

    await expect(store.listCollections()).resolves.toEqual([])
  })

  it('percent-encodes the namespace as one path segment', async () => {
    respond({ result: ['mol-my docs?#'] })
    respond({ result: 'Success' })

    await store.deleteCollection('my docs?#')

    expect(request(1).url).toBe(`${INDEX_URL}/delete-namespace/mol-my%20docs%3F%23`)
  })
})

// ---------------------------------------------------------------------------
// listCollections()
// ---------------------------------------------------------------------------

describe('listCollections()', () => {
  it('returns prefixed namespaces without the prefix, sorted, excluding others', async () => {
    respond({ result: ['', 'mol-zeta', 'other-ns', 'mol-alpha', 'mol-'] })

    await expect(store.listCollections()).resolves.toEqual(['alpha', 'zeta'])

    const { url, init } = request()
    expect(url).toBe(`${INDEX_URL}/list-namespaces`)
    expect(init.method).toBe('GET')
  })

  it('with an empty prefix lists every namespace except the default one', async () => {
    const bare = createProvider({ namespacePrefix: '' })
    respond({ result: ['', 'b', 'a'] })

    await expect(bare.listCollections()).resolves.toEqual(['a', 'b'])
  })

  it('uses a custom prefix', async () => {
    const custom = createProvider({ namespacePrefix: 'app1:' })
    respond({ result: ['app1:docs', 'mol-docs'] })

    await expect(custom.listCollections()).resolves.toEqual(['docs'])
  })

  it('defaults the namespace prefix to mol-', () => {
    expect(UPSTASH_VECTOR_DEFAULT_NAMESPACE_PREFIX).toBe('mol-')
  })
})

// ---------------------------------------------------------------------------
// upsert()
// ---------------------------------------------------------------------------

describe('upsert()', () => {
  it('POSTs vectors to /upsert/{namespace}, storing content in data', async () => {
    respond({ result: 'Success' })

    await store.upsert({
      collection: 'docs',
      records: [
        { id: 'a', embedding: [0.1, 0.2], metadata: { userId: 'u1' }, content: 'hello' },
        { id: 'b', embedding: [0.3, 0.4] },
      ],
    })

    const { url, init, body } = request()
    expect(url).toBe(`${INDEX_URL}/upsert/mol-docs`)
    expect(init.method).toBe('POST')
    expect(body).toEqual([
      { id: 'a', vector: [0.1, 0.2], metadata: { userId: 'u1' }, data: 'hello' },
      { id: 'b', vector: [0.3, 0.4] },
    ])
  })

  it('splits large upserts into batches of 100', async () => {
    mockFetch.mockImplementation(() => Promise.resolve(jsonResponse({ result: 'Success' })))
    const records = Array.from({ length: 250 }, (_, i) => ({ id: `id-${i}`, embedding: [i] }))

    await store.upsert({ collection: 'docs', records })

    expect(mockFetch).toHaveBeenCalledTimes(3)
    const sizes = [0, 1, 2].map((i) => (request(i).body as unknown[]).length)
    expect(sizes).toEqual([100, 100, 50])
    expect((request(2).body as { id: string }[])[0]).toEqual({ id: 'id-200', vector: [200] })
  })

  it('makes no request for an empty record list', async () => {
    await store.upsert({ collection: 'docs', records: [] })

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(['', '.', '..', 'a/b', 'a\\b', '50%', 'tab\there'])(
    'rejects the invalid collection name %j without a request',
    async (collection) => {
      const bare = createProvider({ namespacePrefix: '' })

      await expect(
        bare.upsert({ collection, records: [{ id: 'a', embedding: [1] }] }),
      ).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    },
  )
})

// ---------------------------------------------------------------------------
// query()
// ---------------------------------------------------------------------------

describe('query()', () => {
  it('POSTs to /query/{namespace} with topK 10 by default and maps matches', async () => {
    respond({
      result: [
        {
          id: 'a',
          score: 0.95,
          vector: [0.1, 0.2],
          metadata: { userId: 'u1' },
          data: 'hello',
        },
        { id: 'b', score: 0.5, vector: [0.3, 0.4], metadata: {} },
      ],
    })

    const results = await store.query({ collection: 'docs', embedding: [0.1, 0.2] })

    const { url, init, body } = request()
    expect(url).toBe(`${INDEX_URL}/query/mol-docs`)
    expect(init.method).toBe('POST')
    expect(body).toEqual({
      vector: [0.1, 0.2],
      topK: 10,
      includeMetadata: true,
      includeVectors: true,
      includeData: true,
    })
    expect(results).toEqual([
      {
        record: { id: 'a', embedding: [0.1, 0.2], metadata: { userId: 'u1' }, content: 'hello' },
        score: 0.95,
      },
      {
        record: { id: 'b', embedding: [0.3, 0.4], metadata: undefined, content: undefined },
        score: 0.5,
      },
    ])
  })

  it('passes topK through', async () => {
    respond({ result: [] })

    await store.query({ collection: 'docs', embedding: [1], topK: 3 })

    expect(request().body).toMatchObject({ topK: 3 })
  })

  it('drops matches below minScore', async () => {
    respond({
      result: [
        { id: 'a', score: 0.9 },
        { id: 'b', score: 0.7 },
        { id: 'c', score: 0.2 },
      ],
    })

    const results = await store.query({ collection: 'docs', embedding: [1], minScore: 0.7 })

    expect(results.map((r) => r.record.id)).toEqual(['a', 'b'])
    expect(results[0]?.record.embedding).toEqual([])
  })

  it('compiles every filter operator into one AND-joined Upstash filter', async () => {
    respond({ result: [] })

    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [
        { field: 'userId', operator: 'eq', value: 'u1' },
        { field: 'status', operator: 'ne', value: 'archived' },
        { field: 'published', operator: 'eq', value: true },
        { field: 'year', operator: 'gt', value: 2000 },
        { field: 'year', operator: 'gte', value: 2001 },
        { field: 'rating', operator: 'lt', value: 4.5 },
        { field: 'rating', operator: 'lte', value: 5 },
        { field: 'lang', operator: 'in', value: ['en', 'de', 3] },
      ],
    })

    expect(request().body).toMatchObject({
      filter:
        "userId = 'u1' AND status != 'archived' AND published = true AND year > 2000 AND " +
        "year >= 2001 AND rating < 4.5 AND rating <= 5 AND lang IN ('en', 'de', 3)",
    })
  })

  it('accepts nested and array-index fields', async () => {
    respond({ result: [] })

    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [
        { field: 'geo.city', operator: 'eq', value: 'Istanbul' },
        { field: 'tags[#-1]', operator: 'ne', value: false },
      ],
    })

    expect(request().body).toMatchObject({
      filter: "geo.city = 'Istanbul' AND tags[#-1] != false",
    })
  })

  it('double-quotes a string that contains an apostrophe', async () => {
    respond({ result: [] })

    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'author', operator: 'eq', value: "O'Brien" }],
    })

    expect(request().body).toMatchObject({ filter: `author = "O'Brien"` })
  })

  it.each([
    ['both quote characters', `it's "quoted"`],
    ['a backslash', 'tenant\\'],
  ])('refuses a string value with %s instead of interpolating it', async (_label, value) => {
    await expect(
      store.query({
        collection: 'docs',
        embedding: [1],
        filter: [{ field: 'userId', operator: 'eq', value }],
      }),
    ).rejects.toThrow(/cannot be sent to Upstash Vector/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it.each(["userId = 'x' OR 1", 'user id', '1field', "a'b", ''])(
    'refuses the filter field %j',
    async (field) => {
      await expect(
        store.query({
          collection: 'docs',
          embedding: [1],
          filter: [{ field, operator: 'eq', value: 'u1' }],
        }),
      ).rejects.toThrow(/Invalid filter field/)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('refuses a non-finite number', async () => {
    await expect(
      store.query({
        collection: 'docs',
        embedding: [1],
        filter: [{ field: 'year', operator: 'gt', value: Number.NaN }],
      }),
    ).rejects.toThrow(/finite number/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns no matches for an empty `in` list without a request', async () => {
    const results = await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [
        { field: 'userId', operator: 'eq', value: 'u1' },
        { field: 'lang', operator: 'in', value: [] },
      ],
    })

    expect(results).toEqual([])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('treats a non-array result as an invalid response', async () => {
    respond({ result: { matches: [] } })

    await expect(store.query({ collection: 'docs', embedding: [1] })).rejects.toThrow(
      /unexpected response body/,
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'query',
      error: { name: 'UpstashVectorInvalidResponse' },
    })
  })
})

// ---------------------------------------------------------------------------
// fetch()
// ---------------------------------------------------------------------------

describe('fetch()', () => {
  it('POSTs ids to /fetch/{namespace} and omits missing ids', async () => {
    respond({
      result: [
        { id: 'a', vector: [0.1], metadata: { k: 'v' }, data: 'text' },
        null,
        { id: 'c', vector: [0.3] },
      ],
    })

    const records = await store.fetch({ collection: 'docs', ids: ['a', 'missing', 'c'] })

    const { url, init, body } = request()
    expect(url).toBe(`${INDEX_URL}/fetch/mol-docs`)
    expect(init.method).toBe('POST')
    expect(body).toEqual({
      ids: ['a', 'missing', 'c'],
      includeMetadata: true,
      includeVectors: true,
      includeData: true,
    })
    expect(records).toEqual([
      { id: 'a', embedding: [0.1], metadata: { k: 'v' }, content: 'text' },
      { id: 'c', embedding: [0.3], metadata: undefined, content: undefined },
    ])
  })

  it('returns [] for no ids without a request', async () => {
    await expect(store.fetch({ collection: 'docs', ids: [] })).resolves.toEqual([])
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// delete()
// ---------------------------------------------------------------------------

describe('delete()', () => {
  it('POSTs ids to /delete/{namespace}', async () => {
    respond({ result: { deleted: 2 } })

    await store.delete({ collection: 'docs', ids: ['a', 'b'] })

    const { url, init, body } = request()
    expect(url).toBe(`${INDEX_URL}/delete/mol-docs`)
    expect(init.method).toBe('POST')
    expect(body).toEqual({ ids: ['a', 'b'] })
  })

  it('makes no request for no ids', async () => {
    await store.delete({ collection: 'docs', ids: [] })

    expect(mockFetch).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Vendor errors & telemetry
// ---------------------------------------------------------------------------

describe('vendor errors', () => {
  it('throws UpstashVectorApiError on a 4xx and reports the failure', async () => {
    respond({ error: 'Unauthorized: Invalid auth token', status: 401 }, 401)

    const error = await store.query({ collection: 'docs', embedding: [1] }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(UpstashVectorApiError)
    const apiError = error as UpstashVectorApiError
    expect(apiError.name).toBe('UpstashVectorApiError')
    expect(apiError.status).toBe(401)
    expect(apiError.code).toBeUndefined()
    expect(apiError.body).toEqual({
      error: 'Unauthorized: Invalid auth token',
      status: 401,
      code: undefined,
    })
    expect(apiError.message).toBe('Upstash Vector API error 401: Unauthorized: Invalid auth token')
    // Deliberately untagged so API middleware answers 500, not Upstash's status.
    expect(apiError).not.toHaveProperty('statusCode')
    expect(apiError).not.toHaveProperty('errorKey')
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'ai-vector-store-upstash',
      operation: 'query',
      error: { name: 'UpstashVectorHttp401' },
    })
  })

  it('carries a machine-readable code when the body has one', async () => {
    respond({ error: 'Invalid vector dimension', code: 'invalid_dimension' }, 400)

    await expect(
      store.upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1] }] }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_dimension' })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'upsert',
      error: { name: 'UpstashVectorHttp400' },
    })
  })

  it('reports a 5xx with a non-JSON body using the raw text', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))

    const error = await store.fetch({ collection: 'docs', ids: ['a'] }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(UpstashVectorApiError)
    expect((error as UpstashVectorApiError).status).toBe(502)
    expect((error as UpstashVectorApiError).body).toBeUndefined()
    expect((error as UpstashVectorApiError).message).toBe(
      'Upstash Vector API error 502: <html>Bad Gateway</html>',
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'fetch',
      error: { name: 'UpstashVectorHttp502' },
    })
  })

  it('treats a 200 response carrying an error as a failure', async () => {
    respond({ error: 'Namespace is not valid' })

    await expect(store.delete({ collection: 'docs', ids: ['a'] })).rejects.toMatchObject({
      name: 'UpstashVectorApiError',
      status: 200,
      message: 'Upstash Vector API error 200: Namespace is not valid',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'delete',
      error: { name: 'UpstashVectorHttp200' },
    })
  })

  it('treats a 2xx body without a result as an invalid response', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 200 }))

    await expect(
      store.upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1] }] }),
    ).rejects.toThrow('Upstash Vector API error 200: unexpected response body: no response body')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'upsert',
      error: { name: 'UpstashVectorInvalidResponse' },
    })
  })

  it('reports a network failure and rethrows the original error', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(networkError)

    await expect(store.listCollections()).rejects.toBe(networkError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'listCollections',
      error: networkError,
    })
  })

  it('reports a body read that fails mid-response as a network failure', async () => {
    const readError = new Error('terminated')
    const broken = new Response('{}', { status: 200 })
    vi.spyOn(broken, 'text').mockRejectedValueOnce(readError)
    mockFetch.mockResolvedValueOnce(broken)

    await expect(store.listCollections()).rejects.toBe(readError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'listCollections',
      error: readError,
    })
  })

  it('reports failures under the calling operation name', async () => {
    respond({ error: 'boom' }, 500)

    await expect(store.deleteCollection('docs')).rejects.toThrow(UpstashVectorApiError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: UPSTASH_VECTOR_BOND_ID,
      operation: 'deleteCollection',
      error: { name: 'UpstashVectorHttp500' },
    })
  })
})
