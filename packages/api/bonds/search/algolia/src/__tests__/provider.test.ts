/**
 * Tests for the Algolia search provider: every `SearchProvider` method against
 * a mocked `fetch`, asserting the exact requests sent and the normalized
 * results returned. Nothing reaches the network.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import type { IndexDocument, SearchProvider } from '@molecule/api-search'

import * as barrel from '../index.js'
import { createProvider, provider } from '../provider.js'
import { AlgoliaApiError } from '../transport.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const READ = 'https://APP123-dsn.algolia.net'
const WRITE = 'https://APP123.algolia.net'
const DEFAULT_RANKING = [
  'typo',
  'geo',
  'words',
  'filters',
  'proximity',
  'attribute',
  'exact',
  'custom',
]

/** One request the provider sent. */
interface SentRequest {
  method: string
  origin: string
  path: string
  headers: Headers
  body: unknown
}

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
let sent: SentRequest[] = []

/**
 * Builds a JSON `Response` the way Algolia answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Answers every request with `handler`'s response. When it returns nothing,
 * Algolia's usual answer is used: a published task for a task lookup, a queued
 * task for anything else.
 * @param handler - Picks the response for a request.
 */
const algolia = (
  handler: (request: SentRequest) => Response | undefined = () => undefined,
): void => {
  mockFetch.mockImplementation(async (input, init) => {
    // Split the URL as it was sent: `new URL()` would lowercase the host and
    // resolve `.` and `..` segments, hiding exactly what these tests check.
    const [, origin = '', path = ''] = /^([a-z]+:\/\/[^/]+)(.*)$/.exec(String(input)) ?? []
    const request: SentRequest = {
      method: init?.method ?? 'GET',
      origin,
      path,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    sent.push(request)
    const response = handler(request)
    if (response) return response
    if (request.path.includes('/task/')) return json(200, { status: 'published' })
    return json(200, { taskID: 7 })
  })
}

/**
 * Lists the requests sent so far as `METHOD origin/path` lines.
 * @returns One line per request.
 */
const lines = (): string[] =>
  sent.map((request) => `${request.method} ${request.origin}${request.path}`)

/**
 * Reads one key of a JSON request body.
 * @param body - The request body.
 * @param key - The key to read.
 * @returns The value, or `undefined`.
 */
const read = (body: unknown, key: string): unknown =>
  typeof body === 'object' && body !== null ? Reflect.get(body, key) : undefined

/**
 * Builds documents `d0`, `d1`, … for bulk tests.
 * @param count - How many documents.
 * @returns The documents.
 */
const makeDocuments = (count: number): IndexDocument[] =>
  Array.from({ length: count }, (_value, n) => ({ id: `d${n}`, document: { n } }))

/**
 * Builds search hits `h<from>`, `h<from + 1>`, … for pagination tests.
 * @param from - The first hit's number.
 * @param count - How many hits.
 * @returns The hits.
 */
const makeHits = (from: number, count: number): Array<{ objectID: string }> =>
  Array.from({ length: count }, (_value, n) => ({ objectID: `h${from + n}` }))

describe('Algolia search provider', () => {
  const originalEnv = process.env
  let p: SearchProvider

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    sent = []
    process.env = { ...originalEnv }
    process.env.ALGOLIA_APP_ID = 'APP123'
    process.env.ALGOLIA_API_KEY = 'test-key'
    delete process.env.ALGOLIA_BASE_URL
    algolia()
    p = createProvider()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('createProvider and the exported provider', () => {
    const methods = [
      'createIndex',
      'deleteIndex',
      'index',
      'bulkIndex',
      'search',
      'delete',
      'suggest',
      'getDocument',
    ] as const

    it('returns the full SearchProvider shape', () => {
      for (const method of methods) expect(typeof p[method]).toBe('function')
      expect(Object.keys(p).sort()).toEqual([...methods].sort())
    })

    it('exports a default provider with the same shape', () => {
      for (const method of methods) expect(typeof provider[method]).toBe('function')
    })

    it('exports the public API from the package barrel', () => {
      expect(barrel.provider).toBe(provider)
      expect(barrel.createProvider).toBe(createProvider)
      expect(barrel.AlgoliaApiError).toBe(AlgoliaApiError)
      expect(typeof barrel.algoliaRequest).toBe('function')
      expect(typeof barrel.waitForAlgoliaTask).toBe('function')
      expect(barrel.searchAlgoliaSecretDefinitions).toHaveLength(3)
      expect(barrel.ALGOLIA_DEFAULT_READ_BASE_URL).toContain('algolia.net')
      expect(barrel.ALGOLIA_DEFAULT_WRITE_BASE_URL).toContain('algolia.net')
    })

    it('sends nothing and needs no secret until a method is called', async () => {
      delete process.env.ALGOLIA_APP_ID
      delete process.env.ALGOLIA_API_KEY

      const late = createProvider()
      expect(mockFetch).not.toHaveBeenCalled()

      await expect(late.search('products', { text: '' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      process.env.ALGOLIA_APP_ID = 'LATERAPP'
      process.env.ALGOLIA_API_KEY = 'later-key'
      algolia(() => json(200, { hits: [], nbHits: 0 }))
      await expect(late.search('products', { text: '' })).resolves.toMatchObject({ total: 0 })
      expect(sent[0].origin).toBe('https://LATERAPP-dsn.algolia.net')
    })

    it('the default provider reads the environment on each call', async () => {
      algolia(() => json(200, { hits: [], nbHits: 0 }))

      await provider.search('products', { text: 'widget' })

      expect(lines()).toEqual([`POST ${READ}/1/indexes/products/query`])
      expect(sent[0].headers.get('x-algolia-application-id')).toBe('APP123')
      expect(sent[0].headers.get('x-algolia-api-key')).toBe('test-key')
    })

    it('rejects a negative task timeout', () => {
      expect(() => createProvider({ taskTimeoutMs: -1 })).toThrow(RangeError)
    })

    it('sends every request to ALGOLIA_BASE_URL when it is set', async () => {
      process.env.ALGOLIA_BASE_URL = 'http://localhost:8765/'

      await p.index('products', 'p1', { name: 'Widget' })

      expect(lines()).toEqual([
        'PUT http://localhost:8765/1/indexes/products/p1',
        'GET http://localhost:8765/1/indexes/products/task/7',
      ])
    })
  })

  describe('createIndex', () => {
    it('creates the index with an empty settings update when there is no schema', async () => {
      await p.createIndex('products')

      expect(lines()).toEqual([
        `PUT ${WRITE}/1/indexes/products/settings`,
        `GET ${READ}/1/indexes/products/task/7`,
      ])
      expect(sent[0].body).toEqual({})
      expect(sent[0].headers.get('x-algolia-application-id')).toBe('APP123')
      expect(sent[0].headers.get('x-algolia-api-key')).toBe('test-key')
    })

    it('sends searchable and filterable fields, and no replicas without sortable fields', async () => {
      await p.createIndex('products', {
        fields: { name: 'text', category: 'keyword' },
        searchableFields: ['name'],
        filterableFields: ['category'],
      })

      expect(lines()).toEqual([
        `PUT ${WRITE}/1/indexes/products/settings`,
        `GET ${READ}/1/indexes/products/task/7`,
      ])
      expect(sent[0].body).toEqual({
        searchableAttributes: ['name'],
        attributesForFaceting: ['category'],
      })
    })

    it('creates an ascending and a descending replica for each sortable field', async () => {
      algolia((request) =>
        request.method === 'GET' && request.path.endsWith('/settings')
          ? json(404, { message: 'Index products does not exist', status: 404 })
          : undefined,
      )

      await p.createIndex('products', {
        fields: { name: 'text', category: 'keyword', price: 'number' },
        searchableFields: ['name'],
        filterableFields: ['category'],
        sortableFields: ['price'],
      })

      expect(lines()).toEqual([
        `GET ${WRITE}/1/indexes/products/settings`,
        `PUT ${WRITE}/1/indexes/products/settings`,
        `GET ${READ}/1/indexes/products/task/7`,
        `PUT ${WRITE}/1/indexes/products_price_asc/settings`,
        `PUT ${WRITE}/1/indexes/products_price_desc/settings`,
        `GET ${READ}/1/indexes/products_price_asc/task/7`,
        `GET ${READ}/1/indexes/products_price_desc/task/7`,
      ])
      expect(sent[1].body).toEqual({
        searchableAttributes: ['name'],
        attributesForFaceting: ['category'],
        replicas: ['products_price_asc', 'products_price_desc'],
      })
      expect(sent[3].body).toEqual({
        searchableAttributes: ['name'],
        attributesForFaceting: ['category'],
        ranking: ['asc(price)', ...DEFAULT_RANKING],
      })
      expect(sent[4].body).toEqual({
        searchableAttributes: ['name'],
        attributesForFaceting: ['category'],
        ranking: ['desc(price)', ...DEFAULT_RANKING],
      })
      // The index not existing yet is expected, not a failure.
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('keeps replicas that are already linked and leaves a virtual one alone', async () => {
      algolia((request) =>
        request.method === 'GET' && request.path.endsWith('/settings')
          ? json(200, {
              replicas: [
                'products_by_popularity',
                'virtual(products_price_asc)',
                'products_price_desc',
              ],
            })
          : undefined,
      )

      await p.createIndex('products', {
        fields: { price: 'number', rating: 'number' },
        sortableFields: ['price', 'rating'],
      })

      expect(read(sent[1].body, 'replicas')).toEqual([
        'products_by_popularity',
        'virtual(products_price_asc)',
        'products_price_desc',
        'products_rating_asc',
        'products_rating_desc',
      ])
      const configured = sent
        .filter((request) => request.method === 'PUT')
        .map((request) => request.path)
      expect(configured).toEqual([
        '/1/indexes/products/settings',
        '/1/indexes/products_price_desc/settings',
        '/1/indexes/products_rating_asc/settings',
        '/1/indexes/products_rating_desc/settings',
      ])
    })

    it('waits for the primary before configuring replicas even when waiting is off', async () => {
      const quick = createProvider({ waitForTasks: false })

      await quick.createIndex('products', {
        fields: { price: 'number' },
        sortableFields: ['price'],
      })

      expect(lines()).toEqual([
        `GET ${WRITE}/1/indexes/products/settings`,
        `PUT ${WRITE}/1/indexes/products/settings`,
        `GET ${READ}/1/indexes/products/task/7`,
        `PUT ${WRITE}/1/indexes/products_price_asc/settings`,
        `PUT ${WRITE}/1/indexes/products_price_desc/settings`,
      ])
    })

    it('does not poll at all when waiting is off and there are no replicas', async () => {
      const quick = createProvider({ waitForTasks: false })

      await quick.createIndex('products', { fields: {}, searchableFields: ['name'] })

      expect(lines()).toEqual([`PUT ${WRITE}/1/indexes/products/settings`])
    })

    it('names replicas with the sortReplica option', async () => {
      const custom = createProvider({
        sortReplica: (indexName, sort) =>
          `${indexName}__by_${sort.map((entry) => `${entry.field}-${entry.direction}`).join('+')}`,
      })

      await custom.createIndex('products', {
        fields: { price: 'number' },
        sortableFields: ['price'],
      })

      expect(read(sent[1].body, 'replicas')).toEqual([
        'products__by_price-asc',
        'products__by_price-desc',
      ])
    })

    it('rejects a sortable field that is not a plain field name', async () => {
      await expect(
        p.createIndex('products', { fields: {}, sortableFields: ['price)'] }),
      ).rejects.toThrow('Invalid Algolia sort field')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each(['', '.', '..', '*'])('rejects the index name %j', async (name) => {
      await expect(p.createIndex(name)).rejects.toThrow(TypeError)
      await expect(p.search(name, { text: '' })).rejects.toThrow('Invalid Algolia index name')
      await expect(p.deleteIndex(name)).rejects.toThrow(TypeError)
      await expect(p.index(name, '1', {})).rejects.toThrow(TypeError)
      await expect(p.bulkIndex(name, [])).rejects.toThrow(TypeError)
      await expect(p.delete(name, '1')).rejects.toThrow(TypeError)
      await expect(p.suggest(name, 'a')).rejects.toThrow(TypeError)
      await expect(p.getDocument(name, '1')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws an AlgoliaApiError and reports it when Algolia rejects the settings', async () => {
      algolia((request) =>
        request.method === 'PUT'
          ? json(400, { message: 'Invalid settings', status: 400 })
          : undefined,
      )

      await expect(
        p.createIndex('products', { fields: {}, searchableFields: ['name'] }),
      ).rejects.toBeInstanceOf(AlgoliaApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'createIndex',
        error: { name: 'AlgoliaHttp400' },
      })
    })
  })

  describe('deleteIndex', () => {
    it('deletes the index and waits for the task', async () => {
      algolia((request) =>
        request.method === 'GET' && request.path.endsWith('/settings') ? json(200, {}) : undefined,
      )

      await p.deleteIndex('my index')

      expect(lines()).toEqual([
        `GET ${WRITE}/1/indexes/my%20index/settings`,
        `DELETE ${WRITE}/1/indexes/my%20index`,
        `GET ${READ}/1/indexes/my%20index/task/7`,
      ])
      expect(sent[1].body).toBeUndefined()
    })

    it('deletes the replicas after the primary, so no copy of the documents is left', async () => {
      const quick = createProvider({ waitForTasks: false })
      algolia((request) =>
        request.method === 'GET' && request.path.endsWith('/settings')
          ? json(200, { replicas: ['products_price_asc', 'virtual(products_relevant)'] })
          : undefined,
      )

      await quick.deleteIndex('products')

      // The primary's task is awaited even with waiting off: Algolia refuses
      // to delete a replica that is still linked.
      expect(lines()).toEqual([
        `GET ${WRITE}/1/indexes/products/settings`,
        `DELETE ${WRITE}/1/indexes/products`,
        `GET ${READ}/1/indexes/products/task/7`,
        `DELETE ${WRITE}/1/indexes/products_price_asc`,
        `DELETE ${WRITE}/1/indexes/products_relevant`,
      ])
    })

    it('still sends the delete when the index does not exist (Algolia ignores it)', async () => {
      algolia((request) =>
        request.method === 'GET' && request.path.endsWith('/settings')
          ? json(404, { message: 'Index gone does not exist', status: 404 })
          : undefined,
      )

      await expect(p.deleteIndex('gone')).resolves.toBeUndefined()

      expect(lines()).toContain(`DELETE ${WRITE}/1/indexes/gone`)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws when the API key may not delete the index', async () => {
      algolia((request) =>
        request.method === 'DELETE'
          ? json(403, { message: 'Method not allowed with this API key', status: 403 })
          : undefined,
      )

      await expect(p.deleteIndex('products')).rejects.toMatchObject({
        name: 'AlgoliaApiError',
        status: 403,
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'deleteIndex',
        error: { name: 'AlgoliaHttp403' },
      })
    })
  })

  describe('index', () => {
    it('puts the record under its URL-encoded id and waits for the task', async () => {
      await p.index('products', 'p/1', { name: 'Widget', price: 9.99 })

      expect(lines()).toEqual([
        `PUT ${WRITE}/1/indexes/products/p%2F1`,
        `GET ${READ}/1/indexes/products/task/7`,
      ])
      expect(sent[0].body).toEqual({ name: 'Widget', price: 9.99, objectID: 'p/1' })
      expect(sent[0].headers.get('x-algolia-application-id')).toBe('APP123')
      expect(sent[0].headers.get('x-algolia-api-key')).toBe('test-key')
      expect(sent[0].headers.get('content-type')).toBe('application/json')
    })

    it('stores the given id even when the document carries another objectID', async () => {
      await p.index('products', 'p1', { objectID: 'stale', id: 'own-id' })

      expect(sent[0].body).toEqual({ objectID: 'p1', id: 'own-id' })
    })

    it('resolves without polling when waiting is off', async () => {
      const quick = createProvider({ waitForTasks: false })

      await quick.index('products', 'p1', { name: 'Widget' })

      expect(lines()).toEqual([`PUT ${WRITE}/1/indexes/products/p1`])
    })

    it.each(['settings', 'Settings', 'browse', 'keys', 'deleteByQuery', '.', '..'])(
      'sends the id %j in a batch body, never as a URL segment',
      async (id) => {
        await p.index('products', id, { name: 'Settings page' })

        expect(lines()).toEqual([
          `POST ${WRITE}/1/indexes/products/batch`,
          `GET ${READ}/1/indexes/products/task/7`,
        ])
        expect(sent[0].body).toEqual({
          requests: [{ action: 'updateObject', body: { name: 'Settings page', objectID: id } }],
        })
      },
    )

    it('rejects an empty id before sending anything', async () => {
      await expect(p.index('products', '', { name: 'Widget' })).rejects.toThrow(
        'Algolia document ids must be non-empty strings',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws an AlgoliaApiError and reports it when Algolia rejects the record', async () => {
      algolia(() => json(400, { message: 'Record is too big', status: 400 }))

      await expect(p.index('products', 'p1', { name: 'Widget' })).rejects.toMatchObject({
        name: 'AlgoliaApiError',
        status: 400,
        body: { message: 'Record is too big', status: 400 },
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'index',
        error: { name: 'AlgoliaHttp400' },
      })
    })

    it('reports a network failure and rethrows it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(failure)

      await expect(p.index('products', 'p1', { name: 'Widget' })).rejects.toBe(failure)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'index',
        error: { name: 'AlgoliaError' },
      })
    })

    it('throws a config-missing error when ALGOLIA_API_KEY is not set', async () => {
      delete process.env.ALGOLIA_API_KEY

      await expect(p.index('products', 'p1', { name: 'Widget' })).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('ALGOLIA_API_KEY'),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('bulkIndex', () => {
    it('returns an empty result without a request for no documents', async () => {
      await expect(p.bulkIndex('products', [])).resolves.toEqual({
        indexed: 0,
        failed: 0,
        errors: {},
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('adds or replaces the documents in one batch request', async () => {
      const result = await p.bulkIndex('products', [
        { id: '1', document: { name: 'Widget' } },
        { id: '2', document: { name: 'Gadget', objectID: 'stale' } },
      ])

      expect(result).toEqual({ indexed: 2, failed: 0, errors: {} })
      expect(lines()).toEqual([
        `POST ${WRITE}/1/indexes/products/batch`,
        `GET ${READ}/1/indexes/products/task/7`,
      ])
      expect(sent[0].body).toEqual({
        requests: [
          { action: 'updateObject', body: { name: 'Widget', objectID: '1' } },
          { action: 'updateObject', body: { name: 'Gadget', objectID: '2' } },
        ],
      })
    })

    it('splits a large list into batches of 1,000', async () => {
      const result = await p.bulkIndex('products', makeDocuments(2500))

      expect(result).toEqual({ indexed: 2500, failed: 0, errors: {} })
      const batches = sent.filter((request) => request.path.endsWith('/batch'))
      expect(batches).toHaveLength(3)
      expect(batches[0].body).toHaveProperty('requests.length', 1000)
      expect(batches[1].body).toHaveProperty('requests.length', 1000)
      expect(batches[2].body).toHaveProperty('requests.length', 500)
      expect(batches[2].body).toHaveProperty('requests.0.body.objectID', 'd2000')
    })

    it('reports a rejected batch per document and still indexes the other batches', async () => {
      let batches = 0
      algolia((request) =>
        request.path.endsWith('/batch') && ++batches === 1
          ? json(400, { message: 'Record at the position 3 is too big', status: 400 })
          : undefined,
      )

      const result = await p.bulkIndex('products', makeDocuments(1500))

      expect(result.indexed).toBe(500)
      expect(result.failed).toBe(1000)
      expect(Object.keys(result.errors)).toHaveLength(1000)
      // Algolia's own message can quote request data, so it stays out.
      expect(result.errors.d0).toBe('Algolia rejected the batch.')
      expect(result.errors.d999).toBe('Algolia rejected the batch.')
      expect(result.errors.d1000).toBeUndefined()
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'bulkIndex',
        error: { name: 'AlgoliaHttp400' },
      })
    })

    it('reports a network failure per document', async () => {
      mockFetch.mockRejectedValue(new TypeError('fetch failed'))

      const result = await p.bulkIndex('products', [{ id: '1', document: { name: 'Widget' } }])

      expect(result).toEqual({
        indexed: 0,
        failed: 1,
        errors: { '1': 'Algolia batch request failed.' },
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'bulkIndex',
        error: { name: 'AlgoliaError' },
      })
    })

    it('throws, instead of failing every document, when a secret is missing', async () => {
      delete process.env.ALGOLIA_APP_ID

      await expect(
        p.bulkIndex('products', [{ id: '1', document: { name: 'Widget' } }]),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    })

    it('fails a document with an empty id without sending it', async () => {
      const result = await p.bulkIndex('products', [
        { id: '', document: { name: 'No id' } },
        { id: '2', document: { name: 'Gadget' } },
      ])

      expect(result).toEqual({
        indexed: 1,
        failed: 1,
        errors: { '': 'Document id must be a non-empty string.' },
      })
      expect(sent[0].body).toEqual({
        requests: [{ action: 'updateObject', body: { name: 'Gadget', objectID: '2' } }],
      })
    })

    it('records a failure for an id named like an object internal', async () => {
      algolia(() => json(400, { message: 'Invalid batch', status: 400 }))

      const result = await p.bulkIndex('products', [{ id: '__proto__', document: {} }])

      expect(result.failed).toBe(1)
      expect(Object.entries(result.errors)).toEqual([['__proto__', 'Algolia rejected the batch.']])
    })
  })

  describe('search', () => {
    it('queries the index on the search host and normalizes the hits', async () => {
      algolia(() =>
        json(200, {
          hits: [
            {
              objectID: 'p1',
              id: 'own-id',
              name: 'Widget',
              _highlightResult: { name: { value: 'Widget', matchLevel: 'none', matchedWords: [] } },
              _snippetResult: {},
              _rankingInfo: { nbTypos: 0 },
              _distinctSeqID: 0,
            },
            { objectID: 'p2', name: 'Widget Pro' },
          ],
          nbHits: 42,
          processingTimeMS: 1,
          facets: { category: { tools: 2 } },
        }),
      )

      const result = await p.search('products', { text: 'widget' })

      expect(lines()).toEqual([`POST ${READ}/1/indexes/products/query`])
      expect(sent[0].body).toEqual({
        query: 'widget',
        attributesToHighlight: [],
        offset: 0,
        length: 20,
      })
      expect(sent[0].headers.get('x-algolia-application-id')).toBe('APP123')
      expect(sent[0].headers.get('x-algolia-api-key')).toBe('test-key')
      expect(result.hits).toEqual([
        { id: 'p1', score: 1, document: { id: 'own-id', name: 'Widget' } },
        { id: 'p2', score: 0.5, document: { name: 'Widget Pro' } },
      ])
      expect(result.total).toBe(42)
      expect(result.page).toBe(1)
      expect(result.perPage).toBe(20)
      expect(result.processingTimeMs).toBeGreaterThanOrEqual(0)
      // Facets were not asked for, and highlights were not either.
      expect(result).not.toHaveProperty('facets')
      expect(result.hits[0]).not.toHaveProperty('highlights')
    })

    it('turns page and perPage into an offset and a length', async () => {
      algolia(() => json(200, { hits: [{ objectID: 'p21' }], nbHits: 21 }))

      const result = await p.search('products', { text: 'widget', page: 3, perPage: 10 })

      expect(sent[0].body).toMatchObject({ offset: 20, length: 10 })
      expect(result.page).toBe(3)
      expect(result.perPage).toBe(10)
      // Scores keep falling across pages: this is the 21st hit of the result set.
      expect(result.hits[0].score).toBeCloseTo(1 / 21)
    })

    it.each([{ page: 0 }, { page: 1.5 }, { perPage: -1 }, { perPage: 2.5 }, { page: Number.NaN }])(
      'rejects %j',
      async (paging) => {
        await expect(p.search('products', { text: 'widget', ...paging })).rejects.toThrow(
          RangeError,
        )
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('asks for no hits when perPage is 0, and still returns the total', async () => {
      algolia(() => json(200, { hits: [], nbHits: 7 }))

      const result = await p.search('products', { text: '', perPage: 0 })

      expect(sent).toHaveLength(1)
      expect(sent[0].body).toMatchObject({ offset: 0, length: 0 })
      expect(result).toMatchObject({ hits: [], total: 7, perPage: 0 })
    })

    it('reads a page larger than 1,000 hits in windows', async () => {
      algolia((request) => {
        const offset = Number(read(request.body, 'offset'))
        const length = Number(read(request.body, 'length'))
        return json(200, {
          hits: makeHits(offset, Math.min(length, 2300 - offset)),
          nbHits: 2300,
          facets: { category: { tools: 2300 } },
        })
      })

      const result = await p.search('products', {
        text: '',
        perPage: 2500,
        facets: ['category'],
      })

      expect(
        sent.map((request) => [read(request.body, 'offset'), read(request.body, 'length')]),
      ).toEqual([
        [0, 1000],
        [1000, 1000],
        [2000, 500],
      ])
      // Facet counts are the same for every window, so only the first asks.
      expect(sent.map((request) => read(request.body, 'facets'))).toEqual([
        ['category'],
        undefined,
        undefined,
      ])
      expect(result.hits).toHaveLength(2300)
      expect(result.hits[2299]).toMatchObject({ id: 'h2299' })
      expect(result.total).toBe(2300)
      expect(result.facets).toEqual({ category: [{ value: 'tools', count: 2300 }] })
    })

    it('stops reading windows once the result set is exhausted', async () => {
      algolia(() => json(200, { hits: makeHits(0, 3), nbHits: 3 }))

      const result = await p.search('products', { text: '', perPage: 5000 })

      expect(sent).toHaveLength(1)
      expect(result.hits).toHaveLength(3)
    })

    it.each(['', '   ', '\n\t'])('browses every document for the text %j', async (text) => {
      algolia(() => json(200, { hits: [{ objectID: 'p1' }], nbHits: 1 }))

      const result = await p.search('products', { text })

      expect(read(sent[0].body, 'query')).toBe('')
      expect(result.total).toBe(1)
    })

    it('translates exact-match filters by value type', async () => {
      algolia(() => json(200, { hits: [], nbHits: 0 }))

      await p.search('products', {
        text: 'widget',
        filters: {
          category: 'tools & "hardware"',
          inStock: true,
          archived: false,
          price: 9.99,
          label: '-10%',
          'author.name': 'Ada',
        },
      })

      expect(read(sent[0].body, 'facetFilters')).toEqual([
        'category:tools & "hardware"',
        'inStock:true',
        'archived:false',
        // A leading `-` would negate the filter, so it is escaped.
        'label:\\-10%',
        'author.name:Ada',
      ])
      expect(read(sent[0].body, 'numericFilters')).toEqual(['price = 9.99'])
    })

    it('sends no filter parameters for an empty filter object', async () => {
      algolia(() => json(200, { hits: [], nbHits: 0 }))

      await p.search('products', { text: 'widget', filters: {} })

      expect(sent[0].body).not.toHaveProperty('facetFilters')
      expect(sent[0].body).not.toHaveProperty('numericFilters')
    })

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['an array', ['a', 'b']],
      ['an object', { gte: 1 }],
      ['NaN', Number.NaN],
    ])('rejects a filter value that is %s instead of skipping it', async (_label, value) => {
      await expect(
        p.search('products', { text: 'widget', filters: { ownerId: value } }),
      ).rejects.toThrow(
        new TypeError('Algolia filter "ownerId" must be a string, a number or a boolean'),
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a filter field that is not a plain field name', async () => {
      await expect(
        p.search('products', { text: 'widget', filters: { 'category:tools OR x': 'y' } }),
      ).rejects.toThrow('Invalid Algolia filter field')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('asks for facets and converts their counts', async () => {
      algolia(() =>
        json(200, {
          hits: [],
          nbHits: 8,
          facets: { category: { electronics: 5, clothing: 3 }, brand: {} },
        }),
      )

      const result = await p.search('products', { text: 'widget', facets: ['category', 'brand'] })

      expect(read(sent[0].body, 'facets')).toEqual(['category', 'brand'])
      expect(result.facets).toEqual({
        category: [
          { value: 'electronics', count: 5 },
          { value: 'clothing', count: 3 },
        ],
        brand: [],
      })
    })

    it('returns HTML-escaped highlights keyed by field path', async () => {
      algolia((request) => {
        const open = String(read(request.body, 'highlightPreTag'))
        const close = String(read(request.body, 'highlightPostTag'))
        return json(200, {
          hits: [
            {
              objectID: 'p1',
              name: 'Widget <b>Pro</b> & more',
              _highlightResult: {
                name: {
                  value: `${open}Widget${close} <b>Pro</b> & more`,
                  matchLevel: 'full',
                  matchedWords: ['widget'],
                },
                sku: { value: 'W-1', matchLevel: 'none', matchedWords: [] },
                author: {
                  name: { value: `${open}Wid${close}mer`, matchLevel: 'partial', matchedWords: [] },
                },
                tags: [
                  { value: `${open}widget${close}s`, matchLevel: 'full', matchedWords: [] },
                  { value: 'tools', matchLevel: 'none', matchedWords: [] },
                  { value: `big ${open}widget${close}`, matchLevel: 'full', matchedWords: [] },
                ],
              },
            },
            {
              objectID: 'p2',
              name: 'Gadget',
              _highlightResult: { name: { value: 'Gadget', matchLevel: 'none', matchedWords: [] } },
            },
          ],
          nbHits: 2,
        })
      })

      const result = await p.search('products', { text: 'widget', highlight: true })

      const open = String(read(sent[0].body, 'highlightPreTag'))
      const close = String(read(sent[0].body, 'highlightPostTag'))
      expect(read(sent[0].body, 'attributesToHighlight')).toEqual(['*'])
      // A random marker, not a tag: document text is escaped before tags are added.
      expect(open).toMatch(/^[0-9a-f]{32}\[$/)
      expect(close).toBe(`${open.slice(0, 32)}]`)
      expect(result.hits[0].highlights).toEqual({
        name: ['<em>Widget</em> &lt;b&gt;Pro&lt;/b&gt; &amp; more'],
        'author.name': ['<em>Wid</em>mer'],
        tags: ['<em>widget</em>s', 'big <em>widget</em>'],
      })
      expect(result.hits[0].document).toEqual({ name: 'Widget <b>Pro</b> & more' })
      expect(result.hits[1]).not.toHaveProperty('highlights')
    })

    it('uses a new highlight marker for every search', async () => {
      algolia(() => json(200, { hits: [], nbHits: 0 }))

      await p.search('products', { text: 'widget', highlight: true })
      await p.search('products', { text: 'widget', highlight: true })

      expect(read(sent[0].body, 'highlightPreTag')).not.toBe(read(sent[1].body, 'highlightPreTag'))
    })

    it('queries the replica index of a sorted search', async () => {
      algolia(() => json(200, { hits: [{ objectID: 'p1' }], nbHits: 1 }))

      await p.search('products', {
        text: 'widget',
        sort: [{ field: 'price', direction: 'asc' }],
      })
      await p.search('products', {
        text: 'widget',
        sort: [
          { field: 'price', direction: 'desc' },
          { field: 'rating', direction: 'asc' },
        ],
      })

      expect(lines()).toEqual([
        `POST ${READ}/1/indexes/products_price_asc/query`,
        `POST ${READ}/1/indexes/products_price_desc_rating_asc/query`,
      ])
      // The sort is the replica's ranking; no sort parameter exists to send.
      expect(sent[0].body).toEqual({
        query: 'widget',
        attributesToHighlight: [],
        offset: 0,
        length: 20,
      })
    })

    it('queries the replica the sortReplica option names', async () => {
      const custom = createProvider({ sortReplica: (indexName) => `${indexName}_sorted` })
      algolia(() => json(200, { hits: [], nbHits: 0 }))

      await custom.search('products', {
        text: '',
        sort: [{ field: 'price', direction: 'asc' }],
      })

      expect(lines()).toEqual([`POST ${READ}/1/indexes/products_sorted/query`])
    })

    it('names the missing replica and the fix when a sort has none', async () => {
      algolia(() => json(404, { message: 'Index products_price_asc does not exist', status: 404 }))

      const error = await p
        .search('products', { text: 'widget', sort: [{ field: 'price', direction: 'asc' }] })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(AlgoliaApiError)
      expect(error).toMatchObject({
        message: expect.stringMatching(
          /no replica index "products_price_asc" to sort "products" by price asc\. .*sortableFields.*createIndex\("products", schema\)/,
        ),
        cause: expect.objectContaining({ name: 'AlgoliaApiError', status: 404 }),
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaHttp404' },
      })
    })

    it('throws the AlgoliaApiError itself when an unsorted search finds no index', async () => {
      algolia(() => json(404, { message: 'Index products does not exist', status: 404 }))

      await expect(p.search('products', { text: 'widget' })).rejects.toMatchObject({
        name: 'AlgoliaApiError',
        status: 404,
      })
    })

    it.each([
      [{ field: 'price desc, x', direction: 'asc' as const }, 'Invalid Algolia sort field'],
      [{ field: 'price', direction: 'up' as 'asc' }, 'Invalid Algolia sort direction'],
    ])('rejects the sort %j', async (entry, message) => {
      await expect(p.search('products', { text: '', sort: [entry] })).rejects.toThrow(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws an AlgoliaApiError and reports it on a 5xx', async () => {
      algolia(() => new Response('Service Unavailable', { status: 503 }))

      await expect(p.search('products', { text: 'widget' })).rejects.toMatchObject({
        name: 'AlgoliaApiError',
        status: 503,
        body: undefined,
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaHttp503' },
      })
    })

    it('reports a network failure and rethrows it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(failure)

      await expect(p.search('products', { text: 'widget' })).rejects.toBe(failure)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'search',
        error: { name: 'AlgoliaError' },
      })
    })

    it('throws a config-missing error when ALGOLIA_APP_ID is not set', async () => {
      delete process.env.ALGOLIA_APP_ID

      await expect(p.search('products', { text: 'widget' })).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('ALGOLIA_APP_ID'),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('tolerates a response without hits or a count', async () => {
      algolia(() => json(200, {}))

      await expect(p.search('products', { text: 'widget' })).resolves.toMatchObject({
        hits: [],
        total: 0,
      })
    })
  })

  describe('delete', () => {
    it('deletes the record by its URL-encoded id and waits for the task', async () => {
      await p.delete('products', 'p 1')

      expect(lines()).toEqual([
        `DELETE ${WRITE}/1/indexes/products/p%201`,
        `GET ${READ}/1/indexes/products/task/7`,
      ])
      expect(sent[0].body).toBeUndefined()
    })

    it.each(['settings', 'Settings', 'browse', 'keys', 'deleteByQuery', '.', '..'])(
      'sends the id %j in a batch body, never as a URL segment',
      async (id) => {
        await p.delete('products', id)

        expect(lines()).toEqual([
          `POST ${WRITE}/1/indexes/products/batch`,
          `GET ${READ}/1/indexes/products/task/7`,
        ])
        expect(sent[0].body).toEqual({
          requests: [{ action: 'deleteObject', body: { objectID: id } }],
        })
      },
    )

    it('rejects an empty id, which would address the whole index', async () => {
      await expect(p.delete('products', '')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws an AlgoliaApiError and reports it on failure', async () => {
      algolia(() => json(403, { message: 'Method not allowed with this API key', status: 403 }))

      await expect(p.delete('products', 'p1')).rejects.toBeInstanceOf(AlgoliaApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'delete',
        error: { name: 'AlgoliaHttp403' },
      })
    })
  })

  describe('suggest', () => {
    it('searches with a prefix query and returns ranked suggestions', async () => {
      algolia(() =>
        json(200, {
          hits: [
            { objectID: '1', name: 'Widget' },
            { objectID: '2', name: 'Window' },
          ],
        }),
      )

      const suggestions = await p.suggest('products', 'wi')

      expect(lines()).toEqual([`POST ${READ}/1/indexes/products/query`])
      expect(sent[0].body).toEqual({
        query: 'wi',
        offset: 0,
        length: 10,
        attributesToHighlight: ['*'],
        highlightPreTag: expect.stringMatching(/^[0-9a-f]{32}\[$/),
        highlightPostTag: expect.stringMatching(/^[0-9a-f]{32}\]$/),
      })
      expect(suggestions).toEqual([
        { text: 'Widget', score: 1 },
        { text: 'Window', score: 0.5 },
      ])
    })

    it('passes the limit, the fields and fuzzy matching', async () => {
      algolia(() => json(200, { hits: [] }))

      await p.suggest('products', 'wi', { limit: 5, fields: ['name', 'brand'], fuzzy: false })
      await p.suggest('products', 'wi', { fuzzy: true, fields: [] })

      expect(sent[0].body).toMatchObject({
        length: 5,
        restrictSearchableAttributes: ['name', 'brand'],
        typoTolerance: false,
      })
      expect(sent[1].body).toMatchObject({ length: 10, typoTolerance: true })
      expect(sent[1].body).not.toHaveProperty('restrictSearchableAttributes')
    })

    it('suggests the field the query matched, with its highlight', async () => {
      algolia((request) => {
        const open = String(read(request.body, 'highlightPreTag'))
        const close = String(read(request.body, 'highlightPostTag'))
        return json(200, {
          hits: [
            {
              objectID: '1',
              sku: 'A-1',
              name: 'Widget & Co',
              _highlightResult: {
                sku: { value: 'A-1', matchLevel: 'none', matchedWords: [] },
                name: { value: `${open}Wi${close}dget & Co`, matchLevel: 'full', matchedWords: [] },
              },
            },
            // Nothing matched a text field: fall back to the first one.
            { objectID: '2', sku: 'B-2', name: 'Gadget', _highlightResult: {} },
          ],
        })
      })

      const suggestions = await p.suggest('products', 'wi')

      expect(suggestions).toEqual([
        { text: 'Widget & Co', score: 1, highlighted: '<em>Wi</em>dget &amp; Co' },
        { text: 'B-2', score: 0.5 },
      ])
    })

    it('reads suggestions from the requested fields, nested ones included', async () => {
      algolia(() =>
        json(200, {
          hits: [
            { objectID: '1', sku: 'A-1', author: { name: 'Ada' } },
            { objectID: '2', sku: 'B-2', title: 'Engines' },
          ],
        }),
      )

      const suggestions = await p.suggest('books', 'a', { fields: ['title', 'author.name'] })

      expect(suggestions).toEqual([
        { text: 'Ada', score: 1 },
        { text: 'Engines', score: 0.5 },
      ])
    })

    it('leaves out a hit that has no text to suggest', async () => {
      algolia(() =>
        json(200, {
          hits: [
            { objectID: '1', price: 3, name: '' },
            { objectID: '2', name: 'Widget' },
          ],
        }),
      )

      await expect(p.suggest('products', 'wi')).resolves.toEqual([{ text: 'Widget', score: 0.5 }])
    })

    it.each([-1, 1.5, Number.NaN])('rejects the limit %j', async (limit) => {
      await expect(p.suggest('products', 'wi', { limit })).rejects.toThrow(RangeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws an AlgoliaApiError and reports it on failure', async () => {
      algolia(() => json(404, { message: 'Index products does not exist', status: 404 }))

      await expect(p.suggest('products', 'wi')).rejects.toBeInstanceOf(AlgoliaApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'suggest',
        error: { name: 'AlgoliaHttp404' },
      })
    })
  })

  describe('getDocument', () => {
    it('reads the record from the search host and drops objectID', async () => {
      algolia(() => json(200, { objectID: 'p/1', id: 'own-id', name: 'Widget', price: 9.99 }))

      const document = await p.getDocument('products', 'p/1')

      expect(lines()).toEqual([`GET ${READ}/1/indexes/products/p%2F1`])
      expect(sent[0].headers.get('x-algolia-application-id')).toBe('APP123')
      expect(sent[0].headers.get('x-algolia-api-key')).toBe('test-key')
      expect(document).toEqual({ id: 'own-id', name: 'Widget', price: 9.99 })
    })

    it('returns null for a record that does not exist, without reporting a failure', async () => {
      algolia(() => json(404, { message: 'ObjectID does not exist', status: 404 }))

      await expect(p.getDocument('products', 'missing')).resolves.toBeNull()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it.each(['settings', 'Settings', 'browse', 'keys', 'deleteByQuery', '.', '..'])(
      'looks the id %j up by request body, never as a URL segment',
      async (id) => {
        algolia(() => json(200, { results: [{ objectID: id, title: 'Settings page' }] }))

        const document = await p.getDocument('pages', id)

        expect(lines()).toEqual([`POST ${READ}/1/indexes/*/objects`])
        expect(sent[0].body).toEqual({ requests: [{ indexName: 'pages', objectID: id }] })
        expect(document).toEqual({ title: 'Settings page' })
      },
    )

    it('returns null when a body lookup finds nothing', async () => {
      algolia(() => json(200, { results: [null] }))

      await expect(p.getDocument('pages', 'settings')).resolves.toBeNull()
    })

    it('rejects an empty id before sending anything', async () => {
      await expect(p.getDocument('products', '')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws an AlgoliaApiError and reports it on a 4xx other than 404', async () => {
      algolia(() => json(403, { message: 'Invalid Application-ID or API key', status: 403 }))

      await expect(p.getDocument('products', 'p1')).rejects.toMatchObject({
        name: 'AlgoliaApiError',
        status: 403,
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'search-algolia',
        operation: 'getDocument',
        error: { name: 'AlgoliaHttp403' },
      })
    })
  })
})
