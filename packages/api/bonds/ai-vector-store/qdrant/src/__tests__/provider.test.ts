/**
 * Tests for the Qdrant vector store provider. `fetch` is stubbed — no network.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import type { AIVectorStoreProvider, MetadataFilter } from '@molecule/api-ai-vector-store'
import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  aiVectorStoreQdrantSecretDefinitions,
  createProvider,
  provider,
  QDRANT_DEFAULT_BASE_URL,
  QdrantApiError,
  QdrantConnectionError,
  qdrantErrorCode,
  toQdrantPointId,
} from '../index.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
const mockTrack = vi.mocked(trackBondFailure)

/**
 * Builds a JSON `Response` the way Qdrant answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Builds a Qdrant success envelope.
 * @param result - The `result` field.
 * @returns The response.
 */
const ok = (result: unknown): Response => jsonResponse(200, { result, status: 'ok', time: 0.001 })

/**
 * Builds a Qdrant error envelope.
 * @param status - HTTP status.
 * @param error - Qdrant's error message.
 * @returns The response.
 */
const qdrantError = (status: number, error: string): Response =>
  jsonResponse(status, { status: { error }, time: 0.002 })

/**
 * Builds a `GET /collections/{name}` response for a single-vector collection.
 * @param size - Vector dimension.
 * @param distance - Qdrant distance name.
 * @returns The response.
 */
const collectionInfo = (size: number, distance: string): Response =>
  ok({ status: 'green', config: { params: { vectors: { size, distance } } }, payload_schema: {} })

/**
 * Reads one request the provider made.
 * @param index - Which fetch call (0-based).
 * @returns The URL, method, headers, raw init and parsed JSON body of that call.
 */
const request = (
  index = 0,
): { url: string; method: string; headers: Headers; init: RequestInit; body: unknown } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return {
    url: String(input),
    method: String(init.method),
    headers: new Headers(init.headers),
    init,
    body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
  }
}

/** UUIDv5 shape: version nibble 5, RFC variant. */
const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('Qdrant vector store provider', () => {
  const originalEnv = process.env
  let store: AIVectorStoreProvider

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    delete process.env.QDRANT_URL
    delete process.env.QDRANT_BASE_URL
    delete process.env.QDRANT_API_KEY
    store = createProvider()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  // ===========================================================================
  // Exports
  // ===========================================================================

  describe('exports', () => {
    it('exports a typed provider named qdrant with the full interface', () => {
      expect(provider.name).toBe('qdrant')
      for (const method of [
        'createCollection',
        'deleteCollection',
        'listCollections',
        'upsert',
        'query',
        'fetch',
        'delete',
      ] as const) {
        expect(typeof provider[method]).toBe('function')
      }
    })

    it('exports the default base URL constant', () => {
      expect(QDRANT_DEFAULT_BASE_URL).toBe('http://localhost:6333')
    })

    it('does nothing at creation time (no fetch, no env read errors)', () => {
      process.env.QDRANT_URL = 'not a url'
      expect(() => createProvider()).not.toThrow()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('methods work when destructured (no `this` binding)', async () => {
      mockFetch.mockResolvedValueOnce(ok({ collections: [{ name: 'b' }, { name: 'a' }] }))
      const { listCollections } = store

      await expect(listCollections()).resolves.toEqual(['a', 'b'])
    })
  })

  // ===========================================================================
  // Configuration & secrets
  // ===========================================================================

  describe('configuration', () => {
    it('defaults to http://localhost:6333 with no api-key header', async () => {
      mockFetch.mockResolvedValueOnce(ok({ collections: [] }))

      await store.listCollections()

      const { url, method, headers, init } = request()
      expect(url).toBe('http://localhost:6333/collections')
      expect(method).toBe('GET')
      expect(headers.has('api-key')).toBe(false)
      expect(headers.get('accept')).toBe('application/json')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
    })

    it('reads QDRANT_URL and QDRANT_API_KEY lazily on each call, trimming trailing slashes', async () => {
      const lazy = createProvider()
      process.env.QDRANT_URL = 'https://qdrant.example.com:6333//'
      process.env.QDRANT_API_KEY = 'env-key'
      mockFetch.mockResolvedValueOnce(ok({ collections: [] }))

      await lazy.listCollections()

      const { url, headers } = request()
      expect(url).toBe('https://qdrant.example.com:6333/collections')
      expect(headers.get('api-key')).toBe('env-key')
    })

    it('honors QDRANT_BASE_URL when QDRANT_URL is unset', async () => {
      process.env.QDRANT_BASE_URL = 'http://qdrant.internal:6333'
      mockFetch.mockResolvedValueOnce(ok({ collections: [] }))

      await store.listCollections()

      expect(request().url).toBe('http://qdrant.internal:6333/collections')
    })

    it('prefers QDRANT_URL over QDRANT_BASE_URL', async () => {
      process.env.QDRANT_URL = 'http://primary:6333'
      process.env.QDRANT_BASE_URL = 'http://alias:6333'
      mockFetch.mockResolvedValueOnce(ok({ collections: [] }))

      await store.listCollections()

      expect(request().url).toBe('http://primary:6333/collections')
    })

    it('explicit config wins over the environment', async () => {
      process.env.QDRANT_URL = 'http://env:6333'
      process.env.QDRANT_API_KEY = 'env-key'
      const configured = createProvider({ url: 'http://config:7000', apiKey: 'config-key' })
      mockFetch.mockResolvedValueOnce(ok({ collections: [] }))

      await configured.listCollections()

      const { url, headers } = request()
      expect(url).toBe('http://config:7000/collections')
      expect(headers.get('api-key')).toBe('config-key')
    })

    it('keeps a reverse-proxy path prefix', async () => {
      process.env.QDRANT_URL = 'https://proxy.example.com/qdrant/'
      mockFetch.mockResolvedValueOnce(ok({ collections: [] }))

      await store.listCollections()

      expect(request().url).toBe('https://proxy.example.com/qdrant/collections')
    })

    it('throws config.notConfigured for a Qdrant Cloud URL without QDRANT_API_KEY', async () => {
      process.env.QDRANT_URL = 'https://abc-123.eu-central.aws.cloud.qdrant.io:6333'

      const error = await store.listCollections().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('QDRANT_API_KEY')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'listCollections',
        error: { name: 'QdrantNotConfigured' },
      })
    })

    it('accepts a Qdrant Cloud URL once QDRANT_API_KEY is set', async () => {
      process.env.QDRANT_URL = 'https://abc-123.eu-central.aws.cloud.qdrant.io:6333'
      process.env.QDRANT_API_KEY = 'cloud-key'
      mockFetch.mockResolvedValueOnce(ok({ collections: [] }))

      await store.listCollections()

      expect(request().headers.get('api-key')).toBe('cloud-key')
    })

    it.each(['localhost:6333', 'not a url', 'ftp://qdrant.example.com'])(
      'rejects a non-http(s) URL (%s) without dialing it',
      async (value) => {
        process.env.QDRANT_URL = value

        await expect(store.listCollections()).rejects.toThrow(TypeError)
        await expect(store.listCollections()).rejects.toThrow(/must be an http\(s\) URL/)
        expect(mockFetch).not.toHaveBeenCalled()
        expect(mockTrack).toHaveBeenCalledWith({
          bond: 'ai-vector-store-qdrant',
          operation: 'listCollections',
          error: { name: 'QdrantInvalidUrl' },
        })
      },
    )

    it('registers its secret definitions with @molecule/api-secrets', () => {
      expect(aiVectorStoreQdrantSecretDefinitions.map((d) => d.key)).toEqual([
        'QDRANT_URL',
        'QDRANT_API_KEY',
      ])
      for (const definition of aiVectorStoreQdrantSecretDefinitions) {
        expect(definition.required).toBe(false)
        expect(definition.description).toMatch(/^Qdrant (URL|API key) — /)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
    })
  })

  // ===========================================================================
  // createCollection()
  // ===========================================================================

  describe('createCollection()', () => {
    it('probes, then creates a missing collection with a Cosine vector by default', async () => {
      mockFetch
        .mockResolvedValueOnce(qdrantError(404, "Not found: Collection `docs` doesn't exist!"))
        .mockResolvedValueOnce(ok(true))

      await store.createCollection({ name: 'docs', dimension: 1536 })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(request(0)).toMatchObject({
        url: 'http://localhost:6333/collections/docs',
        method: 'GET',
      })
      const create = request(1)
      expect(create.url).toBe('http://localhost:6333/collections/docs')
      expect(create.method).toBe('PUT')
      expect(create.headers.get('content-type')).toBe('application/json')
      expect(create.body).toEqual({ vectors: { size: 1536, distance: 'Cosine' } })
      // The probe's 404 is an expected answer, not a failure.
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it.each([
      ['euclidean', 'Euclid'],
      ['inner_product', 'Dot'],
      ['cosine', 'Cosine'],
    ] as const)('maps metric %s to Qdrant distance %s', async (metric, distance) => {
      mockFetch.mockResolvedValueOnce(qdrantError(404, 'Not found')).mockResolvedValueOnce(ok(true))

      await store.createCollection({ name: 'docs', dimension: 3, metric })

      expect(request(1).body).toEqual({ vectors: { size: 3, distance } })
    })

    it('uses config.defaultMetric when the call omits a metric', async () => {
      const euclid = createProvider({ defaultMetric: 'euclidean' })
      mockFetch.mockResolvedValueOnce(qdrantError(404, 'Not found')).mockResolvedValueOnce(ok(true))

      await euclid.createCollection({ name: 'docs', dimension: 3 })

      expect(request(1).body).toEqual({ vectors: { size: 3, distance: 'Euclid' } })
    })

    it('is a no-op when the collection exists with the same dimension', async () => {
      mockFetch.mockResolvedValueOnce(collectionInfo(1536, 'Dot'))

      await store.createCollection({ name: 'docs', dimension: 1536, metric: 'cosine' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(request(0).method).toBe('GET')
    })

    it('throws when the collection exists with a different dimension', async () => {
      mockFetch.mockResolvedValueOnce(collectionInfo(768, 'Cosine'))

      await expect(store.createCollection({ name: 'docs', dimension: 1536 })).rejects.toThrow(
        /already exists with dimension 768, cannot recreate with dimension 1536/,
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('re-checks a collection created concurrently (409) and accepts the same dimension', async () => {
      mockFetch
        .mockResolvedValueOnce(qdrantError(404, 'Not found'))
        .mockResolvedValueOnce(qdrantError(409, 'Collection `docs` already exists!'))
        .mockResolvedValueOnce(collectionInfo(3, 'Cosine'))

      await store.createCollection({ name: 'docs', dimension: 3 })

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(request(2).method).toBe('GET')
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('throws when a concurrently created collection (409) has another dimension', async () => {
      mockFetch
        .mockResolvedValueOnce(qdrantError(404, 'Not found'))
        .mockResolvedValueOnce(qdrantError(409, 'Collection `docs` already exists!'))
        .mockResolvedValueOnce(collectionInfo(4, 'Cosine'))

      await expect(store.createCollection({ name: 'docs', dimension: 3 })).rejects.toThrow(
        /already exists with dimension 4/,
      )
    })

    it('refuses an existing collection with named vectors', async () => {
      mockFetch.mockResolvedValueOnce(
        ok({ config: { params: { vectors: { text: { size: 3, distance: 'Cosine' } } } } }),
      )

      await expect(store.createCollection({ name: 'docs', dimension: 3 })).rejects.toThrow(
        /uses named vectors/,
      )
    })

    it('refuses an existing collection with an unknown distance', async () => {
      mockFetch.mockResolvedValueOnce(collectionInfo(3, 'Hamming'))

      await expect(store.createCollection({ name: 'docs', dimension: 3 })).rejects.toThrow(
        /uses distance "Hamming"/,
      )
    })

    it('applies collectionPrefix and URL-encodes the collection name', async () => {
      const prefixed = createProvider({ collectionPrefix: 'app-' })
      mockFetch.mockResolvedValueOnce(qdrantError(404, 'Not found')).mockResolvedValueOnce(ok(true))

      await prefixed.createCollection({ name: 'my docs/1', dimension: 3 })

      expect(request(1).url).toBe('http://localhost:6333/collections/app-my%20docs%2F1')
    })

    it('throws QdrantApiError and tracks the failure on a 5xx', async () => {
      mockFetch
        .mockResolvedValueOnce(qdrantError(404, 'Not found'))
        .mockResolvedValueOnce(qdrantError(500, 'Service internal error: disk full'))

      const error = await store
        .createCollection({ name: 'docs', dimension: 3 })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(QdrantApiError)
      expect(error).toMatchObject({
        name: 'QdrantApiError',
        status: 500,
        code: 'server_error',
        body: { error: 'Service internal error: disk full', time: 0.002 },
      })
      expect((error as Error).message).toBe(
        'Qdrant API error 500: Service internal error: disk full',
      )
      // Deliberately untagged so the API middleware answers 500, not Qdrant's status.
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(mockTrack).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'createCollection',
        error: { name: 'QdrantHttp500' },
      })
    })
  })

  // ===========================================================================
  // deleteCollection() / listCollections()
  // ===========================================================================

  describe('deleteCollection()', () => {
    it('sends DELETE /collections/{name}', async () => {
      mockFetch.mockResolvedValueOnce(ok(true))

      await store.deleteCollection('docs')

      expect(request()).toMatchObject({
        url: 'http://localhost:6333/collections/docs',
        method: 'DELETE',
        body: undefined,
      })
    })

    it('is a no-op (no throw, no telemetry) when the collection does not exist', async () => {
      mockFetch.mockResolvedValueOnce(qdrantError(404, 'Not found'))

      await expect(store.deleteCollection('missing')).resolves.toBeUndefined()
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('forgets the cached distance so a recreated collection is re-read', async () => {
      mockFetch
        .mockResolvedValueOnce(collectionInfo(3, 'Cosine'))
        .mockResolvedValueOnce(ok({ points: [] }))
        .mockResolvedValueOnce(ok(true))
        .mockResolvedValueOnce(collectionInfo(3, 'Euclid'))
        .mockResolvedValueOnce(ok({ points: [] }))

      await store.query({ collection: 'docs', embedding: [1, 0, 0] })
      await store.deleteCollection('docs')
      await store.query({ collection: 'docs', embedding: [1, 0, 0] })

      expect(mockFetch.mock.calls.map((_, i) => request(i).method)).toEqual([
        'GET',
        'POST',
        'DELETE',
        'GET',
        'POST',
      ])
    })
  })

  describe('listCollections()', () => {
    it('returns collection names sorted', async () => {
      mockFetch.mockResolvedValueOnce(
        ok({ collections: [{ name: 'zeta' }, { name: 'alpha' }, { name: 'mid' }] }),
      )

      await expect(store.listCollections()).resolves.toEqual(['alpha', 'mid', 'zeta'])
    })

    it('returns only prefixed collections, prefix stripped', async () => {
      const prefixed = createProvider({ collectionPrefix: 'app-' })
      mockFetch.mockResolvedValueOnce(
        ok({ collections: [{ name: 'app-docs' }, { name: 'other' }, { name: 'app-faq' }] }),
      )

      await expect(prefixed.listCollections()).resolves.toEqual(['docs', 'faq'])
    })

    it('throws and tracks an unexpected response shape', async () => {
      mockFetch.mockResolvedValueOnce(ok({ unexpected: true }))

      await expect(store.listCollections()).rejects.toThrow(
        'Unexpected Qdrant response for listCollections: result.collections is not an array.',
      )
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'listCollections',
        error: { name: 'QdrantUnexpectedResponse' },
      })
    })
  })

  // ===========================================================================
  // upsert()
  // ===========================================================================

  describe('upsert()', () => {
    it('does nothing for an empty record list', async () => {
      await store.upsert({ collection: 'docs', records: [] })

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('PUTs points with UUID ids, the vector, and id/content/metadata payload', async () => {
      mockFetch.mockResolvedValueOnce(ok({ operation_id: 1, status: 'completed' }))

      await store.upsert({
        collection: 'docs',
        records: [
          { id: 'doc-1', embedding: [0.1, 0.2], content: 'hello', metadata: { userId: 'u1' } },
          { id: 'doc-2', embedding: [0.3, 0.4] },
        ],
      })

      const { url, method, body } = request()
      expect(url).toBe('http://localhost:6333/collections/docs/points?wait=true')
      expect(method).toBe('PUT')
      expect(body).toEqual({
        points: [
          {
            id: toQdrantPointId('doc-1'),
            vector: [0.1, 0.2],
            payload: { userId: 'u1', _mol_id: 'doc-1', _mol_content: 'hello' },
          },
          { id: toQdrantPointId('doc-2'), vector: [0.3, 0.4], payload: { _mol_id: 'doc-2' } },
        ],
      })
    })

    it('reserved payload keys win over same-named metadata', async () => {
      mockFetch.mockResolvedValueOnce(ok({ status: 'completed' }))

      await store.upsert({
        collection: 'docs',
        records: [{ id: 'real', embedding: [1], metadata: { _mol_id: 'spoofed', tag: 'x' } }],
      })

      expect(request().body).toEqual({
        points: [
          { id: toQdrantPointId('real'), vector: [1], payload: { _mol_id: 'real', tag: 'x' } },
        ],
      })
    })

    it('batches 100 points per request', async () => {
      mockFetch.mockImplementation(async () => ok({ status: 'completed' }))
      const records = Array.from({ length: 250 }, (_, i) => ({ id: `r${i}`, embedding: [i] }))

      await store.upsert({ collection: 'docs', records })

      expect(mockFetch).toHaveBeenCalledTimes(3)
      const sizes = [0, 1, 2].map((i) => {
        const body = request(i).body as { points: unknown[] }
        return body.points.length
      })
      expect(sizes).toEqual([100, 100, 50])
    })

    it('throws QdrantApiError (bad_request) and tracks a vendor 400', async () => {
      mockFetch.mockResolvedValueOnce(
        qdrantError(400, 'Wrong input: Vector dimension error: expected dim: 3, got 2'),
      )

      const error = await store
        .upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1, 2] }] })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(QdrantApiError)
      expect(error).toMatchObject({ status: 400, code: 'bad_request' })
      expect((error as Error).message).toContain('expected dim: 3, got 2')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'upsert',
        error: { name: 'QdrantHttp400' },
      })
    })
  })

  // ===========================================================================
  // query()
  // ===========================================================================

  describe('query()', () => {
    it('reads the distance, POSTs to the Query API, and maps points back to records', async () => {
      mockFetch.mockResolvedValueOnce(collectionInfo(2, 'Cosine')).mockResolvedValueOnce(
        ok({
          points: [
            {
              id: toQdrantPointId('doc-2'),
              version: 1,
              score: 0.5,
              payload: { _mol_id: 'doc-2' },
              vector: [0, 1],
            },
            {
              id: toQdrantPointId('doc-1'),
              version: 1,
              score: 0.9,
              payload: { _mol_id: 'doc-1', _mol_content: 'hello', userId: 'u1' },
              vector: [0.6, 0.8],
            },
          ],
        }),
      )

      const results = await store.query({ collection: 'docs', embedding: [0.6, 0.8] })

      expect(request(0)).toMatchObject({
        url: 'http://localhost:6333/collections/docs',
        method: 'GET',
      })
      const search = request(1)
      expect(search.url).toBe('http://localhost:6333/collections/docs/points/query')
      expect(search.method).toBe('POST')
      expect(search.body).toEqual({
        query: [0.6, 0.8],
        limit: 10,
        with_payload: true,
        with_vector: true,
      })
      expect(results).toEqual([
        {
          record: {
            id: 'doc-1',
            embedding: [0.6, 0.8],
            content: 'hello',
            metadata: { userId: 'u1' },
          },
          score: 0.9,
        },
        { record: { id: 'doc-2', embedding: [0, 1] }, score: 0.5 },
      ])
    })

    it('passes topK as limit', async () => {
      mockFetch
        .mockResolvedValueOnce(collectionInfo(2, 'Cosine'))
        .mockResolvedValueOnce(ok({ points: [] }))

      await store.query({ collection: 'docs', embedding: [1, 0], topK: 3 })

      expect(request(1).body).toMatchObject({ limit: 3 })
    })

    it('caches the collection distance across queries', async () => {
      mockFetch
        .mockResolvedValueOnce(collectionInfo(2, 'Cosine'))
        .mockImplementation(async () => ok({ points: [] }))

      await store.query({ collection: 'docs', embedding: [1, 0] })
      await store.query({ collection: 'docs', embedding: [0, 1] })

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(request(2).method).toBe('POST')
    })

    it('needs no collection read after createCollection made the collection', async () => {
      mockFetch
        .mockResolvedValueOnce(qdrantError(404, 'Not found'))
        .mockResolvedValueOnce(ok(true))
        .mockResolvedValueOnce(ok({ points: [{ id: 'x', score: 2, payload: { _mol_id: 'a' } }] }))

      await store.createCollection({ name: 'docs', dimension: 2, metric: 'euclidean' })
      const results = await store.query({ collection: 'docs', embedding: [1, 0] })

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(results[0].score).toBeCloseTo(1 / 3)
    })

    it.each([
      ['Euclid', [0, 1, 3], [1, 0.5, 0.25]],
      ['Manhattan', [1], [0.5]],
      ['Dot', [12.5, -2], [12.5, -2]],
      ['Cosine', [0.75, -0.25], [0.75, -0.25]],
    ] as const)('normalizes %s scores', async (distance, raw, expected) => {
      mockFetch.mockResolvedValueOnce(collectionInfo(1, distance)).mockResolvedValueOnce(
        ok({
          points: raw.map((score, i) => ({ id: i, score, payload: { _mol_id: `r${i}` } })),
        }),
      )

      const results = await store.query({ collection: 'docs', embedding: [1] })

      expect(results.map((r) => r.score)).toEqual(expected)
    })

    it('drops results below minScore (on the normalized score)', async () => {
      mockFetch.mockResolvedValueOnce(collectionInfo(1, 'Euclid')).mockResolvedValueOnce(
        ok({
          points: [
            { id: 1, score: 0, payload: { _mol_id: 'near' } },
            { id: 2, score: 4, payload: { _mol_id: 'far' } },
          ],
        }),
      )

      const results = await store.query({ collection: 'docs', embedding: [1], minScore: 0.5 })

      expect(results.map((r) => r.record.id)).toEqual(['near'])
    })

    it('falls back to the Qdrant point id for points written by other tools', async () => {
      mockFetch.mockResolvedValueOnce(collectionInfo(1, 'Cosine')).mockResolvedValueOnce(
        ok({
          points: [
            { id: 42, score: 0.9, payload: { source: 'etl' }, vector: [1] },
            { id: 'abc', score: 0.8, vector: { text: [1] } },
          ],
        }),
      )

      const results = await store.query({ collection: 'docs', embedding: [1] })

      expect(results).toEqual([
        { record: { id: '42', embedding: [1], metadata: { source: 'etl' } }, score: 0.9 },
        { record: { id: 'abc', embedding: [] }, score: 0.8 },
      ])
    })

    it('throws QdrantApiError (not_found) and tracks a query on a missing collection', async () => {
      mockFetch.mockResolvedValueOnce(
        qdrantError(404, "Not found: Collection `nope` doesn't exist!"),
      )

      const error = await store
        .query({ collection: 'nope', embedding: [1] })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(QdrantApiError)
      expect(error).toMatchObject({ status: 404, code: 'not_found' })
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'query',
        error: { name: 'QdrantHttp404' },
      })
    })

    it('throws and tracks a 2xx response without result.points', async () => {
      mockFetch
        .mockResolvedValueOnce(collectionInfo(1, 'Cosine'))
        .mockResolvedValueOnce(ok([{ id: 1, score: 1 }]))

      await expect(store.query({ collection: 'docs', embedding: [1] })).rejects.toThrow(
        'Unexpected Qdrant response for query: result.points is not an array.',
      )
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'query',
        error: { name: 'QdrantUnexpectedResponse' },
      })
    })

    describe('filters', () => {
      /**
       * Runs a query with filters and returns the `filter` sent to Qdrant.
       * @param filter - Molecule metadata filters.
       * @returns The Qdrant filter in the request body.
       */
      const sentFilter = async (filter: MetadataFilter[]): Promise<unknown> => {
        mockFetch
          .mockResolvedValueOnce(collectionInfo(1, 'Cosine'))
          .mockResolvedValueOnce(ok({ points: [] }))
        await store.query({ collection: 'docs', embedding: [1], filter })
        return (request(1).body as { filter?: unknown }).filter
      }

      it('sends no filter for an empty filter list', async () => {
        await expect(sentFilter([])).resolves.toBeUndefined()
      })

      it('translates eq for strings, integers and booleans to match.value', async () => {
        await expect(
          sentFilter([
            { field: 'userId', operator: 'eq', value: 'u1' },
            { field: 'year', operator: 'eq', value: 2024 },
            { field: 'public', operator: 'eq', value: true },
          ]),
        ).resolves.toEqual({
          must: [
            { key: 'userId', match: { value: 'u1' } },
            { key: 'year', match: { value: 2024 } },
            { key: 'public', match: { value: true } },
          ],
        })
      })

      it('translates eq on a fractional number to a closed range', async () => {
        await expect(
          sentFilter([{ field: 'price', operator: 'eq', value: 9.99 }]),
        ).resolves.toEqual({ must: [{ key: 'price', range: { gte: 9.99, lte: 9.99 } }] })
      })

      it('translates ne so records missing the field never match', async () => {
        await expect(
          sentFilter([{ field: 'status', operator: 'ne', value: 'archived' }]),
        ).resolves.toEqual({
          must_not: [
            { key: 'status', match: { value: 'archived' } },
            { is_empty: { key: 'status' } },
          ],
        })
      })

      it('translates gt/gte/lt/lte to ranges', async () => {
        await expect(
          sentFilter([
            { field: 'a', operator: 'gt', value: 1 },
            { field: 'b', operator: 'gte', value: 2 },
            { field: 'c', operator: 'lt', value: 3.5 },
            { field: 'd', operator: 'lte', value: 4 },
          ]),
        ).resolves.toEqual({
          must: [
            { key: 'a', range: { gt: 1 } },
            { key: 'b', range: { gte: 2 } },
            { key: 'c', range: { lt: 3.5 } },
            { key: 'd', range: { lte: 4 } },
          ],
        })
      })

      it('translates a single-kind in list to one match.any', async () => {
        await expect(
          sentFilter([{ field: 'tag', operator: 'in', value: ['a', 'b'] }]),
        ).resolves.toEqual({ must: [{ key: 'tag', match: { any: ['a', 'b'] } }] })
      })

      it('splits a mixed in list into should alternatives Qdrant accepts', async () => {
        await expect(
          sentFilter([{ field: 'v', operator: 'in', value: ['x', 1, 2, 2.5] }]),
        ).resolves.toEqual({
          must: [
            {
              should: [
                { key: 'v', match: { any: ['x'] } },
                { key: 'v', match: { any: [1, 2] } },
                { key: 'v', range: { gte: 2.5, lte: 2.5 } },
              ],
            },
          ],
        })
      })

      it('combines must and must_not clauses', async () => {
        await expect(
          sentFilter([
            { field: 'userId', operator: 'eq', value: 'u1' },
            { field: 'draft', operator: 'ne', value: true },
          ]),
        ).resolves.toEqual({
          must: [{ key: 'userId', match: { value: 'u1' } }],
          must_not: [{ key: 'draft', match: { value: true } }, { is_empty: { key: 'draft' } }],
        })
      })

      it('answers an empty in list with no results and no request', async () => {
        const results = await store.query({
          collection: 'docs',
          embedding: [1],
          filter: [{ field: 'tag', operator: 'in', value: [] }],
        })

        expect(results).toEqual([])
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('throws on an operator outside the MetadataFilter union', async () => {
        const bogus = { field: 'x', operator: 'regex', value: 'a.*' } as unknown as MetadataFilter

        await expect(
          store.query({ collection: 'docs', embedding: [1], filter: [bogus] }),
        ).rejects.toThrow('Unsupported filter operator: "regex"')
        expect(mockFetch).not.toHaveBeenCalled()
      })
    })
  })

  // ===========================================================================
  // fetch() / delete()
  // ===========================================================================

  describe('fetch()', () => {
    it('returns [] for no ids without a request', async () => {
      await expect(store.fetch({ collection: 'docs', ids: [] })).resolves.toEqual([])
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('POSTs the mapped point ids and returns records with original ids', async () => {
      mockFetch.mockResolvedValueOnce(
        ok([
          {
            id: toQdrantPointId('doc-1'),
            payload: { _mol_id: 'doc-1', _mol_content: 'hi', lang: 'en' },
            vector: [0.1, 0.2],
          },
        ]),
      )

      const records = await store.fetch({ collection: 'docs', ids: ['doc-1', 'missing'] })

      const { url, method, body } = request()
      expect(url).toBe('http://localhost:6333/collections/docs/points')
      expect(method).toBe('POST')
      expect(body).toEqual({
        ids: [toQdrantPointId('doc-1'), toQdrantPointId('missing')],
        with_payload: true,
        with_vector: true,
      })
      expect(records).toEqual([
        { id: 'doc-1', embedding: [0.1, 0.2], content: 'hi', metadata: { lang: 'en' } },
      ])
    })

    it('throws and tracks a vendor error', async () => {
      mockFetch.mockResolvedValueOnce(qdrantError(503, 'Service unavailable'))

      await expect(store.fetch({ collection: 'docs', ids: ['a'] })).rejects.toBeInstanceOf(
        QdrantApiError,
      )
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'fetch',
        error: { name: 'QdrantHttp503' },
      })
    })
  })

  describe('delete()', () => {
    it('does nothing for no ids', async () => {
      await store.delete({ collection: 'docs', ids: [] })

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('POSTs the mapped point ids to points/delete and waits', async () => {
      mockFetch.mockResolvedValueOnce(ok({ status: 'completed' }))

      await store.delete({ collection: 'docs', ids: ['doc-1', 'doc-2'] })

      expect(request()).toMatchObject({
        url: 'http://localhost:6333/collections/docs/points/delete?wait=true',
        method: 'POST',
        body: { points: [toQdrantPointId('doc-1'), toQdrantPointId('doc-2')] },
      })
    })
  })

  // ===========================================================================
  // Transport failures
  // ===========================================================================

  describe('transport failures', () => {
    it('wraps a network failure in QdrantConnectionError and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await store.listCollections().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(QdrantConnectionError)
      expect(error).toMatchObject({
        name: 'QdrantConnectionError',
        origin: 'http://localhost:6333',
        timedOut: false,
        cause,
      })
      expect((error as Error).message).toContain('Could not reach Qdrant at http://localhost:6333')
      expect(error).not.toHaveProperty('statusCode')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'listCollections',
        error: { name: 'QdrantConnectionError' },
      })
    })

    it('reports a timeout with the configured limit', async () => {
      const timed = createProvider({ timeoutMs: 5000 })
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await timed.listCollections().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(QdrantConnectionError)
      expect(error).toMatchObject({ timedOut: true })
      expect((error as Error).message).toBe(
        'Qdrant at http://localhost:6333 did not respond within 5000 ms.',
      )
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-vector-store-qdrant',
        operation: 'listCollections',
        error: { name: 'QdrantTimeout' },
      })
    })

    it('never puts URL credentials in the request URL or error message', async () => {
      process.env.QDRANT_URL = 'http://' + 'user:hunter2' + '@qdrant.internal:6333'
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      const error = await store.listCollections().catch((e: unknown) => e)

      expect(request().url).toBe('http://qdrant.internal:6333/collections')
      expect((error as Error).message).not.toContain('hunter2')
    })

    it('uses the raw text of a non-JSON error body', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('Must provide an API key or an Authorization bearer token', { status: 401 }),
      )

      const error = await store.listCollections().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(QdrantApiError)
      expect(error).toMatchObject({ status: 401, code: 'unauthorized', body: undefined })
      expect((error as Error).message).toBe(
        'Qdrant API error 401: Must provide an API key or an Authorization bearer token',
      )
    })

    it('reports an empty error body', async () => {
      mockFetch.mockResolvedValueOnce(new Response('', { status: 502 }))

      await expect(store.listCollections()).rejects.toThrow(
        'Qdrant API error 502: no response body',
      )
    })

    it.each([
      [400, 'bad_request'],
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'not_found'],
      [409, 'conflict'],
      [429, 'rate_limited'],
      [500, 'server_error'],
      [504, 'server_error'],
      [418, 'http_418'],
    ])('maps status %i to code %s', (status, code) => {
      expect(qdrantErrorCode(status)).toBe(code)
    })
  })

  // ===========================================================================
  // toQdrantPointId()
  // ===========================================================================

  describe('toQdrantPointId()', () => {
    it('returns a UUIDv5', () => {
      for (const id of ['doc-1', '', 'ünïcødé 文档', 'a'.repeat(1000)]) {
        expect(toQdrantPointId(id)).toMatch(UUID_V5)
      }
    })

    it('is deterministic and distinct per id', () => {
      expect(toQdrantPointId('doc-1')).toBe(toQdrantPointId('doc-1'))
      expect(toQdrantPointId('doc-1')).not.toBe(toQdrantPointId('doc-2'))
      expect(toQdrantPointId('Doc-1')).not.toBe(toQdrantPointId('doc-1'))
    })

    it('never changes (stored points are addressed by it)', () => {
      expect(toQdrantPointId('doc-1')).toBe(PINNED_DOC_1_POINT_ID)
    })
  })
})

/** The point id `doc-1` has always mapped to — changing it orphans every stored point. */
const PINNED_DOC_1_POINT_ID = '2ffb090e-9732-5e75-84d7-2aca35bbcff7'
