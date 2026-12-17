import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import type { AIVectorStoreProvider } from '@molecule/api-ai-vector-store'
import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  WEAVIATE_BATCH_ERROR_CODE,
  WEAVIATE_GRAPHQL_ERROR_CODE,
  WeaviateApiError,
  WeaviateConnectionError,
  weaviateErrorCode,
} from '../errors.js'
import { toWeaviateObjectId } from '../names.js'
import { createProvider, provider, WEAVIATE_DEFAULT_BASE_URL } from '../provider.js'
import { aiVectorStoreWeaviateSecretDefinitions } from '../secrets.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockFetch = vi.fn<typeof fetch>()
const tracked = vi.mocked(trackBondFailure)

/** The properties every class created by the provider starts with. */
const BASE = ['_mol_id', '_mol_content', '_mol_metadata', '_mol_keys']

/**
 * Builds a Response with a JSON body (or no body).
 *
 * @param status - HTTP status.
 * @param body - JSON body; `undefined` for none.
 * @returns The response.
 */
function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * Builds a class definition as `GET /v1/schema/{class}` returns it.
 *
 * @param options - Class name, recorded dimension, distance and property names.
 * @returns The class definition.
 */
function classSchema(
  options: { name?: string; dimension?: number; distance?: string; properties?: string[] } = {},
): Record<string, unknown> {
  return {
    class: options.name ?? 'Mol_docs',
    ...(options.dimension === undefined
      ? {}
      : { description: `Molecule vector collection "docs" (dimension ${options.dimension})` }),
    vectorizer: 'none',
    vectorIndexConfig: { distance: options.distance ?? 'cosine' },
    properties: (options.properties ?? BASE).map((name) => ({ name, dataType: ['text'] })),
  }
}

/** A recorded fetch call. */
interface Call {
  url: string
  method: string | undefined
  headers: Record<string, string>
  redirect: RequestRedirect | undefined
  body: unknown
}

/**
 * Reads one recorded fetch call.
 *
 * @param index - The call index.
 * @returns The call's URL, method, headers, redirect mode and parsed body.
 */
function call(index: number): Call {
  const entry = mockFetch.mock.calls[index]
  if (!entry) throw new Error(`fetch call #${index} was not made`)
  const [input, init] = entry
  return {
    url: String(input),
    method: init?.method,
    headers: (init?.headers ?? {}) as Record<string, string>,
    redirect: init?.redirect,
    body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
  }
}

/**
 * Reads the GraphQL document sent by one recorded call.
 *
 * @param index - The call index.
 * @returns The `query` string.
 */
function graphqlQuery(index: number): string {
  const { url, body } = call(index)
  expect(url).toBe('http://localhost:8080/v1/graphql')
  return (body as { query: string }).query
}

/**
 * Builds a GraphQL `Get` response for `Mol_docs`.
 *
 * @param objects - The result objects.
 * @returns The response.
 */
function getResponse(objects: unknown[]): Response {
  return json(200, { data: { Get: { Mol_docs: objects } } })
}

/**
 * Builds a stored object as GraphQL returns it.
 *
 * @param id - Record id.
 * @param options - Distance, vector, content and metadata.
 * @returns The object.
 */
function storedObject(
  id: string,
  options: { distance?: number; vector?: number[]; content?: string; metadata?: unknown } = {},
): Record<string, unknown> {
  return {
    _mol_id: id,
    _mol_content: options.content ?? null,
    _mol_metadata: options.metadata === undefined ? null : JSON.stringify(options.metadata),
    _additional: {
      id: toWeaviateObjectId(id),
      vector: options.vector ?? [1, 0],
      ...(options.distance === undefined ? {} : { distance: options.distance }),
    },
  }
}

/**
 * Expects one `bond.failure` event.
 *
 * @param operation - The operation.
 * @param name - The telemetry error class.
 */
function expectTracked(operation: string, name: string): void {
  expect(tracked).toHaveBeenCalledWith({
    bond: 'ai-vector-store-weaviate',
    operation,
    error: { name },
  })
}

let store: AIVectorStoreProvider

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('WEAVIATE_URL', '')
  vi.stubEnv('WEAVIATE_BASE_URL', '')
  vi.stubEnv('WEAVIATE_API_KEY', '')
  store = createProvider()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// ---------------------------------------------------------------------------
// Shape, secrets, configuration
// ---------------------------------------------------------------------------

describe('exports', () => {
  it('exports a typed provider with every AIVectorStoreProvider method', () => {
    expect(provider.name).toBe('weaviate')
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
    expect(createProvider().name).toBe('weaviate')
  })

  it('exports the default base URL', () => {
    expect(WEAVIATE_DEFAULT_BASE_URL).toBe('http://localhost:8080')
  })

  it('does not dial anything at import or creation time', () => {
    createProvider({ url: 'https://abc.c0.europe-west3.gcp.weaviate.cloud' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('registers its secret definitions', () => {
    expect(aiVectorStoreWeaviateSecretDefinitions.map((definition) => definition.key)).toEqual([
      'WEAVIATE_URL',
      'WEAVIATE_API_KEY',
    ])
    for (const definition of aiVectorStoreWeaviateSecretDefinitions) {
      expect(definition.required).toBe(false)
      expect(definition.description).toMatch(/^Weaviate (URL|API key) — /)
      expect(getSecretDefinition(definition.key)).toEqual(definition)
    }
  })
})

describe('configuration', () => {
  it('defaults to http://localhost:8080 with no Authorization header and redirects refused', async () => {
    mockFetch.mockResolvedValueOnce(json(200, { classes: [] }))

    await store.listCollections()

    const { url, method, headers, redirect } = call(0)
    expect(url).toBe('http://localhost:8080/v1/schema')
    expect(method).toBe('GET')
    expect(redirect).toBe('error')
    expect(headers.Authorization).toBeUndefined()
    expect(headers.Accept).toBe('application/json')
  })

  it('reads WEAVIATE_URL and WEAVIATE_API_KEY on each call, not at creation', async () => {
    const lateStore = createProvider()
    vi.stubEnv('WEAVIATE_URL', 'https://abc.c0.europe-west3.gcp.weaviate.cloud/')
    vi.stubEnv('WEAVIATE_API_KEY', 'env-key')
    mockFetch.mockResolvedValueOnce(json(200, { classes: [] }))

    await lateStore.listCollections()

    expect(call(0).url).toBe('https://abc.c0.europe-west3.gcp.weaviate.cloud/v1/schema')
    expect(call(0).headers.Authorization).toBe('Bearer env-key')
  })

  it('honors the WEAVIATE_BASE_URL override, with WEAVIATE_URL taking precedence', async () => {
    vi.stubEnv('WEAVIATE_BASE_URL', 'http://weaviate.internal:8080')
    mockFetch.mockImplementation(async () => json(200, { classes: [] }))

    await store.listCollections()
    vi.stubEnv('WEAVIATE_URL', 'http://primary:8080')
    await store.listCollections()

    expect(call(0).url).toBe('http://weaviate.internal:8080/v1/schema')
    expect(call(1).url).toBe('http://primary:8080/v1/schema')
  })

  it('prefers explicit config over the environment and drops a trailing /v1', async () => {
    vi.stubEnv('WEAVIATE_URL', 'http://ignored:8080')
    vi.stubEnv('WEAVIATE_API_KEY', 'ignored-key')
    const configured = createProvider({
      url: 'https://proxy.example.com/weaviate/v1/',
      apiKey: 'cfg-key',
    })
    mockFetch.mockResolvedValueOnce(json(200, { classes: [] }))

    await configured.listCollections()

    expect(call(0).url).toBe('https://proxy.example.com/weaviate/v1/schema')
    expect(call(0).headers.Authorization).toBe('Bearer cfg-key')
  })

  it.each(['https://abc.c0.europe-west3.gcp.weaviate.cloud', 'https://abc.weaviate.network'])(
    'throws config.notConfigured for the Weaviate Cloud host %s without an API key',
    async (url) => {
      vi.stubEnv('WEAVIATE_URL', url)

      const error = await store.listCollections().catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('WEAVIATE_API_KEY')
      expect(mockFetch).not.toHaveBeenCalled()
      expectTracked('listCollections', 'WeaviateNotConfigured')
    },
  )

  it.each([
    'not a url',
    'ftp://weaviate.example.com',
    'https://' + 'user:secret' + '@weaviate.example.com',
  ])('refuses the invalid URL %s without dialing or echoing it', async (url) => {
    const bad = createProvider({ url })

    const error = await bad.listCollections().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).not.toContain('secret')
    expect(mockFetch).not.toHaveBeenCalled()
    expectTracked('listCollections', 'WeaviateInvalidUrl')
  })

  it('rejects an invalid class prefix at creation', () => {
    expect(() => createProvider({ classPrefix: 'mol_' })).toThrow(TypeError)
    expect(() => createProvider({ classPrefix: 'Mol-' })).toThrow(TypeError)
    expect(() => createProvider({ classPrefix: '' })).toThrow(TypeError)
  })

  it('uses a custom class prefix for every class', async () => {
    const custom = createProvider({ classPrefix: 'App_' })
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ name: 'App_docs', dimension: 2 })))

    await custom.createCollection({ name: 'docs', dimension: 2 })

    expect(call(0).url).toBe('http://localhost:8080/v1/schema/App_docs')
  })
})

// ---------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------

describe('createCollection()', () => {
  it('creates a class with no vectorizer, cosine distance and the dimension recorded', async () => {
    mockFetch
      .mockResolvedValueOnce(json(404))
      .mockResolvedValueOnce(json(200, { class: 'Mol_docs' }))

    await store.createCollection({ name: 'docs', dimension: 1536 })

    expect(call(0)).toMatchObject({
      url: 'http://localhost:8080/v1/schema/Mol_docs',
      method: 'GET',
    })
    const created = call(1)
    expect(created).toMatchObject({ url: 'http://localhost:8080/v1/schema', method: 'POST' })
    expect(created.headers['Content-Type']).toBe('application/json')
    expect(created.body).toEqual({
      class: 'Mol_docs',
      description: 'Molecule vector collection "docs" (dimension 1536)',
      vectorizer: 'none',
      vectorIndexType: 'hnsw',
      vectorIndexConfig: { distance: 'cosine' },
      properties: [
        {
          name: '_mol_id',
          dataType: ['text'],
          tokenization: 'field',
          indexFilterable: true,
          indexSearchable: false,
        },
        {
          name: '_mol_content',
          dataType: ['text'],
          tokenization: 'word',
          indexFilterable: false,
          indexSearchable: true,
        },
        {
          name: '_mol_metadata',
          dataType: ['text'],
          indexFilterable: false,
          indexSearchable: false,
        },
        {
          name: '_mol_keys',
          dataType: ['text[]'],
          tokenization: 'field',
          indexFilterable: true,
          indexSearchable: false,
        },
      ],
    })
  })

  it.each([
    ['euclidean', 'l2-squared'],
    ['inner_product', 'dot'],
    ['cosine', 'cosine'],
  ] as const)('maps the %s metric to Weaviate distance %s', async (metric, distance) => {
    mockFetch.mockResolvedValueOnce(json(404)).mockResolvedValueOnce(json(200, {}))

    await store.createCollection({ name: 'docs', dimension: 3, metric })

    expect(call(1).body).toMatchObject({ vectorIndexConfig: { distance } })
  })

  it('uses config.defaultMetric when the request has no metric', async () => {
    const dot = createProvider({ defaultMetric: 'inner_product' })
    mockFetch.mockResolvedValueOnce(json(404)).mockResolvedValueOnce(json(200, {}))

    await dot.createCollection({ name: 'docs', dimension: 3 })

    expect(call(1).body).toMatchObject({ vectorIndexConfig: { distance: 'dot' } })
  })

  it('encodes collection names into valid, distinct class names', async () => {
    mockFetch.mockResolvedValueOnce(json(404)).mockResolvedValueOnce(json(200, {}))

    await store.createCollection({ name: 'my-docs', dimension: 3 })

    expect(call(0).url).toBe('http://localhost:8080/v1/schema/Mol_my_2ddocs')
    expect(call(1).body).toMatchObject({ class: 'Mol_my_2ddocs' })
  })

  it('is a no-op when the class exists with the same dimension', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 3 })))

    await store.createCollection({ name: 'docs', dimension: 3 })

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws when the class exists with a different dimension', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 3 })))

    await expect(store.createCollection({ name: 'docs', dimension: 1536 })).rejects.toThrow(
      'already exists with dimension 3, cannot recreate with dimension 1536',
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('accepts an existing class that records no dimension', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema()))

    await expect(store.createCollection({ name: 'docs', dimension: 3 })).resolves.toBeUndefined()
  })

  it('accepts a class created concurrently between the probe and the create', async () => {
    mockFetch
      .mockResolvedValueOnce(json(404))
      .mockResolvedValueOnce(
        json(422, { error: [{ message: 'class name "Mol_docs" already exists' }] }),
      )
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 3 })))

    await expect(store.createCollection({ name: 'docs', dimension: 3 })).resolves.toBeUndefined()
    expect(tracked).not.toHaveBeenCalled()
  })

  it('throws the refusal when the class still does not exist', async () => {
    mockFetch
      .mockResolvedValueOnce(json(404))
      .mockResolvedValueOnce(json(422, { error: [{ message: 'invalid class name' }] }))
      .mockResolvedValueOnce(json(404))

    const error = await store
      .createCollection({ name: 'docs', dimension: 3 })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateApiError)
    expect(error).toMatchObject({
      status: 422,
      code: 'unprocessable',
      body: { messages: ['invalid class name'] },
    })
    expect((error as Error).message).toBe('Weaviate API error 422: invalid class name')
    expectTracked('createCollection', 'WeaviateHttp422')
  })

  it.each([0, -1, 1.5])('refuses the dimension %s', async (dimension) => {
    await expect(store.createCollection({ name: 'docs', dimension })).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('deleteCollection()', () => {
  it('deletes the class', async () => {
    mockFetch.mockResolvedValueOnce(json(200))

    await store.deleteCollection('docs')

    expect(call(0)).toMatchObject({
      url: 'http://localhost:8080/v1/schema/Mol_docs',
      method: 'DELETE',
    })
  })

  it('is a no-op for a class that does not exist', async () => {
    mockFetch.mockResolvedValueOnce(json(404))

    await expect(store.deleteCollection('docs')).resolves.toBeUndefined()
    expect(tracked).not.toHaveBeenCalled()
  })

  it('throws WeaviateApiError and tracks a server error', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

    const error = await store.deleteCollection('docs').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateApiError)
    expect(error).toMatchObject({ status: 502, code: 'server_error', body: undefined })
    expect((error as Error).message).toBe('Weaviate API error 502: <html>Bad gateway</html>')
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expectTracked('deleteCollection', 'WeaviateHttp502')
  })

  it('forgets the cached class, so a later query reads the schema again', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 2 })))
      .mockResolvedValueOnce(json(200))
      .mockResolvedValueOnce(json(404))

    await store.createCollection({ name: 'docs', dimension: 2 })
    await store.deleteCollection('docs')

    await expect(store.query({ collection: 'docs', embedding: [1, 0] })).rejects.toThrow(
      'does not exist',
    )
    expect(call(2).url).toBe('http://localhost:8080/v1/schema/Mol_docs')
  })
})

describe('listCollections()', () => {
  it('returns decoded collection names of prefixed classes only, sorted', async () => {
    mockFetch.mockResolvedValueOnce(
      json(200, {
        classes: [
          { class: 'Mol_zeta' },
          { class: 'Article' },
          { class: 'Mol_my_2ddocs' },
          { class: 'Mol_caf_c3_a9' },
          { class: 'Mol_bad_zz' },
          { class: 'Mol_alpha' },
        ],
      }),
    )

    await expect(store.listCollections()).resolves.toEqual(['alpha', 'café', 'my-docs', 'zeta'])
  })

  it('returns [] when the schema has no classes', async () => {
    mockFetch.mockResolvedValueOnce(json(200, {}))

    await expect(store.listCollections()).resolves.toEqual([])
  })

  it('throws and tracks an unexpected response shape', async () => {
    mockFetch.mockResolvedValueOnce(json(200, { classes: 'nope' }))

    await expect(store.listCollections()).rejects.toThrow('Unexpected Weaviate response')
    expectTracked('listCollections', 'WeaviateUnexpectedResponse')
  })
})

// ---------------------------------------------------------------------------
// upsert
// ---------------------------------------------------------------------------

describe('upsert()', () => {
  it('does nothing for an empty record list', async () => {
    await store.upsert({ collection: 'docs', records: [] })

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('adds missing typed metadata properties, then writes objects through the batch API', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 2 })))
      .mockResolvedValueOnce(json(200, {}))
      .mockResolvedValueOnce(json(200, {}))
      .mockResolvedValueOnce(json(200, {}))
      .mockResolvedValueOnce(json(200, [{ id: toWeaviateObjectId('doc-1'), result: {} }]))

    await store.upsert({
      collection: 'docs',
      records: [
        {
          id: 'doc-1',
          embedding: [0.6, 0.8],
          content: 'PTO policy',
          metadata: { userId: 'u1', page: 3, draft: false, tags: ['hr'], nested: { a: 1 } },
        },
      ],
    })

    expect(mockFetch).toHaveBeenCalledTimes(5)
    expect(call(0)).toMatchObject({
      url: 'http://localhost:8080/v1/schema/Mol_docs',
      method: 'GET',
    })
    const added = [1, 2, 3].map((index) => call(index))
    for (const request of added) {
      expect(request).toMatchObject({
        url: 'http://localhost:8080/v1/schema/Mol_docs/properties',
        method: 'POST',
      })
    }
    expect(added.map((request) => request.body)).toEqual([
      {
        name: '_mol_s_userId',
        dataType: ['text'],
        tokenization: 'field',
        indexFilterable: true,
        indexSearchable: false,
      },
      { name: '_mol_n_page', dataType: ['number'], indexFilterable: true, indexSearchable: false },
      {
        name: '_mol_b_draft',
        dataType: ['boolean'],
        indexFilterable: true,
        indexSearchable: false,
      },
    ])

    const batch = call(4)
    expect(batch).toMatchObject({ url: 'http://localhost:8080/v1/batch/objects', method: 'POST' })
    expect(batch.body).toEqual({
      objects: [
        {
          class: 'Mol_docs',
          id: toWeaviateObjectId('doc-1'),
          vector: [0.6, 0.8],
          properties: {
            _mol_id: 'doc-1',
            _mol_content: 'PTO policy',
            _mol_metadata: JSON.stringify({
              userId: 'u1',
              page: 3,
              draft: false,
              tags: ['hr'],
              nested: { a: 1 },
            }),
            _mol_keys: ['userId', 'page', 'draft', 'tags', 'nested'],
            _mol_s_userId: 'u1',
            _mol_n_page: 3,
            _mol_b_draft: false,
          },
        },
      ],
    })
  })

  it('does not re-add properties the class already has, and sends the API key', async () => {
    const keyed = createProvider({ apiKey: 'secret-key' })
    mockFetch
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 2, properties: [...BASE, '_mol_s_userId'] })),
      )
      .mockResolvedValueOnce(json(200, []))

    await keyed.upsert({
      collection: 'docs',
      records: [{ id: 'a', embedding: [1, 0], metadata: { userId: 'u1' } }],
    })

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(call(1).url).toBe('http://localhost:8080/v1/batch/objects')
    expect(call(0).headers.Authorization).toBe('Bearer secret-key')
    expect(call(1).headers.Authorization).toBe('Bearer secret-key')
  })

  it('stores no metadata properties for a record without metadata', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 2 })))
      .mockResolvedValueOnce(json(200, []))

    await store.upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1, 0] }] })

    expect(call(1).body).toEqual({
      objects: [
        {
          class: 'Mol_docs',
          id: toWeaviateObjectId('a'),
          vector: [1, 0],
          properties: { _mol_id: 'a' },
        },
      ],
    })
  })

  it('stores a key whose values differ in type under separate typed properties', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_ref', '_mol_n_ref'] })),
      )
      .mockResolvedValueOnce(json(200, []))

    await store.upsert({
      collection: 'docs',
      records: [
        { id: 'a', embedding: [1], metadata: { ref: '1' } },
        { id: 'b', embedding: [1], metadata: { ref: 1 } },
      ],
    })

    const objects = (call(1).body as { objects: { properties: Record<string, unknown> }[] }).objects
    expect(objects[0].properties).toMatchObject({ _mol_s_ref: '1' })
    expect(objects[0].properties).not.toHaveProperty('_mol_n_ref')
    expect(objects[1].properties).toMatchObject({ _mol_n_ref: 1 })
    expect(objects[1].properties).not.toHaveProperty('_mol_s_ref')
  })

  it('keeps the last record for a repeated id', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(200, []))

    await store.upsert({
      collection: 'docs',
      records: [
        { id: 'a', embedding: [1], content: 'old' },
        { id: 'a', embedding: [2], content: 'new' },
      ],
    })

    const objects = (
      call(1).body as { objects: { vector: number[]; properties: Record<string, unknown> }[] }
    ).objects
    expect(objects).toHaveLength(1)
    expect(objects[0].vector).toEqual([2])
    expect(objects[0].properties._mol_content).toBe('new')
  })

  it('writes 100 objects per batch request', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(200, []))
      .mockResolvedValueOnce(json(200, []))
    const records = Array.from({ length: 150 }, (_, i) => ({ id: `r${i}`, embedding: [i] }))

    await store.upsert({ collection: 'docs', records })

    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect((call(1).body as { objects: unknown[] }).objects).toHaveLength(100)
    expect((call(2).body as { objects: unknown[] }).objects).toHaveLength(50)
  })

  it('reads the schema fresh on every upsert', async () => {
    mockFetch.mockImplementation(async () => json(200, []))
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(200, []))
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))

    await store.upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1] }] })
    await store.upsert({ collection: 'docs', records: [{ id: 'b', embedding: [1] }] })

    expect(call(2)).toMatchObject({
      url: 'http://localhost:8080/v1/schema/Mol_docs',
      method: 'GET',
    })
  })

  it('validates every embedding length against the recorded dimension before writing', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 3 })))

    await expect(
      store.upsert({
        collection: 'docs',
        records: [
          { id: 'ok', embedding: [1, 2, 3] },
          { id: 'short', embedding: [1, 2] },
        ],
      }),
    ).rejects.toThrow('Embedding for record "short" has length 2, expected 3 for collection "docs"')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws and tracks when the collection was never created (no auto-created class)', async () => {
    mockFetch.mockResolvedValueOnce(json(404))

    await expect(
      store.upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1] }] }),
    ).rejects.toThrow(
      'Weaviate collection "docs" (class Mol_docs) does not exist — call createCollection({ name, dimension }) first.',
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expectTracked('upsert', 'WeaviateCollectionNotFound')
  })

  it.each([
    ['a NaN', [Number.NaN]],
    ['an Infinity', [Number.POSITIVE_INFINITY]],
    ['a string', ['1']],
  ])('refuses an embedding containing %s before dialing', async (_label, embedding) => {
    await expect(
      store.upsert({
        collection: 'docs',
        records: [{ id: 'a', embedding: embedding as number[] }],
      }),
    ).rejects.toThrow('Embedding for record "a" must be an array of finite numbers.')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a non-finite top-level metadata number before writing', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))

    await expect(
      store.upsert({
        collection: 'docs',
        records: [{ id: 'a', embedding: [1], metadata: { score: Number.NaN } }],
      }),
    ).rejects.toThrow('Metadata "score" of record "a" is NaN')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('accepts a property another writer added concurrently', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(422, { error: [{ message: 'property already exists' }] }))
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_userId'] })),
      )
      .mockResolvedValueOnce(json(200, []))

    await store.upsert({
      collection: 'docs',
      records: [{ id: 'a', embedding: [1], metadata: { userId: 'u1' } }],
    })

    expect(call(3).url).toBe('http://localhost:8080/v1/batch/objects')
    expect(tracked).not.toHaveBeenCalled()
  })

  it('throws the refusal when a property cannot be added', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(422, { error: [{ message: 'invalid property name' }] }))
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))

    await expect(
      store.upsert({
        collection: 'docs',
        records: [{ id: 'a', embedding: [1], metadata: { userId: 'u1' } }],
      }),
    ).rejects.toThrow('Weaviate API error 422: invalid property name')
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expectTracked('upsert', 'WeaviateHttp422')
  })

  it('throws WeaviateApiError (batch_error) naming the record when Weaviate rejects an object', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 1 }))).mockResolvedValueOnce(
      json(200, [
        { id: toWeaviateObjectId('good'), result: {} },
        {
          id: toWeaviateObjectId('bad'),
          result: { errors: { error: [{ message: 'vector lengths do not match' }] } },
        },
      ]),
    )

    const error = await store
      .upsert({
        collection: 'docs',
        records: [
          { id: 'good', embedding: [1] },
          { id: 'bad', embedding: [2] },
        ],
      })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateApiError)
    expect(error).toMatchObject({
      status: 200,
      code: WEAVIATE_BATCH_ERROR_CODE,
      body: { messages: ['record "bad": vector lengths do not match'] },
    })
    expect((error as Error).message).toBe(
      'Weaviate batch error: record "bad": vector lengths do not match',
    )
    expectTracked('upsert', 'WeaviateBatchError')
  })

  it('throws WeaviateApiError and tracks a 5xx from the batch endpoint', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(500, { error: [{ message: 'disk full' }] }))

    const error = await store
      .upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1] }] })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateApiError)
    expect(error).toMatchObject({ status: 500, code: 'server_error' })
    expectTracked('upsert', 'WeaviateHttp500')
  })

  it('throws WeaviateConnectionError and tracks a network failure', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

    const error = await store
      .upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1] }] })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateConnectionError)
    expect(error).toMatchObject({ origin: 'http://localhost:8080', timedOut: false })
    expect((error as Error).message).toContain('Could not reach Weaviate at http://localhost:8080')
    expect((error as Error).cause).toBeInstanceOf(TypeError)
    expectTracked('upsert', 'WeaviateConnectionError')
  })

  it('throws WeaviateConnectionError and tracks a timeout', async () => {
    const quick = createProvider({ timeoutMs: 1234 })
    mockFetch.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))

    const error = await quick
      .upsert({ collection: 'docs', records: [{ id: 'a', embedding: [1] }] })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateConnectionError)
    expect(error).toMatchObject({ timedOut: true })
    expect((error as Error).message).toBe(
      'Weaviate at http://localhost:8080 did not respond within 1234 ms.',
    )
    expectTracked('upsert', 'WeaviateTimeout')
  })
})

// ---------------------------------------------------------------------------
// query
// ---------------------------------------------------------------------------

describe('query()', () => {
  it('sends a nearVector GraphQL query and maps results to normalized cosine scores', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 2 }))).mockResolvedValueOnce(
      getResponse([
        storedObject('far', { distance: 1, vector: [0, 1] }),
        storedObject('near', {
          distance: 0.2,
          vector: [0.6, 0.8],
          content: 'PTO policy',
          metadata: { userId: 'u1', tags: ['hr'] },
        }),
      ]),
    )

    const results = await store.query({ collection: 'docs', embedding: [0.6, 0.8], topK: 5 })

    expect(call(0).url).toBe('http://localhost:8080/v1/schema/Mol_docs')
    expect(call(1).method).toBe('POST')
    expect(graphqlQuery(1)).toBe(
      '{ Get { Mol_docs(nearVector: {vector: [0.6, 0.8]}, limit: 5) { _mol_id _mol_content ' +
        '_mol_metadata _additional { id distance vector } } } }',
    )
    expect(results).toEqual([
      {
        record: {
          id: 'near',
          embedding: [0.6, 0.8],
          content: 'PTO policy',
          metadata: { userId: 'u1', tags: ['hr'] },
        },
        score: 0.9,
      },
      { record: { id: 'far', embedding: [0, 1] }, score: 0.5 },
    ])
  })

  it('defaults topK to 10 and reads the schema only once per collection', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(getResponse([]))
      .mockResolvedValueOnce(getResponse([]))

    await store.query({ collection: 'docs', embedding: [1] })
    await store.query({ collection: 'docs', embedding: [1] })

    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(graphqlQuery(1)).toContain('limit: 10')
    expect(graphqlQuery(2)).toContain('limit: 10')
  })

  it.each([
    ['dot', 0.75, -0.75],
    ['l2-squared', 4, 1 / 3],
    ['manhattan', 1, 0.5],
  ])('normalizes %s distance %s to score %s', async (distance, raw, score) => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1, distance })))
      .mockResolvedValueOnce(getResponse([storedObject('a', { distance: raw })]))

    const [result] = await store.query({ collection: 'docs', embedding: [1] })

    expect(result.score).toBeCloseTo(score, 10)
  })

  it('drops results below minScore', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(
        getResponse([
          storedObject('good', { distance: 0.1 }),
          storedObject('weak', { distance: 1.2 }),
        ]),
      )

    const results = await store.query({ collection: 'docs', embedding: [1], minScore: 0.5 })

    expect(results.map((result) => result.record.id)).toEqual(['good'])
  })

  it('filters with eq on the typed string property', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_userId'] })),
      )
      .mockResolvedValueOnce(
        getResponse([storedObject('a', { distance: 0, metadata: { userId: 'u1' } })]),
      )

    const results = await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'userId', operator: 'eq', value: 'u1' }],
    })

    expect(graphqlQuery(1)).toContain(
      'where: {operator: Equal, path: ["_mol_s_userId"], valueText: "u1"}',
    )
    expect(results.map((result) => result.record.id)).toEqual(['a'])
  })

  it('writes a hostile filter value as an escaped GraphQL string literal', async () => {
    const hostile = 'u1"}) { _additional { vector } } Other(where: {path: ["x"]'
    mockFetch
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_userId'] })),
      )
      .mockResolvedValueOnce(getResponse([]))

    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'userId', operator: 'eq', value: hostile }],
    })

    const query = graphqlQuery(1)
    expect(query).toContain(`valueText: ${JSON.stringify(hostile)}`)
    // With the escaped literal swapped out, the document is exactly the benign one.
    expect(query.replace(JSON.stringify(hostile), '"VALUE"')).toBe(
      '{ Get { Mol_docs(nearVector: {vector: [1]}, limit: 10, where: {operator: Equal, path: ' +
        '["_mol_s_userId"], valueText: "VALUE"}) { _mol_id _mol_content _mol_metadata _additional ' +
        '{ id distance vector } } } }',
    )
  })

  it('encodes metadata keys into property names and writes them as string literals', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_user_2did'] })),
      )
      .mockResolvedValueOnce(getResponse([]))

    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'user-id', operator: 'eq', value: 'u1' }],
    })

    expect(graphqlQuery(1)).toContain('path: ["_mol_s_user_2did"]')
  })

  it('combines filters with And, using typed properties and operators', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(
          200,
          classSchema({
            dimension: 1,
            properties: [...BASE, '_mol_n_page', '_mol_b_draft', '_mol_s_lang'],
          }),
        ),
      )
      .mockResolvedValueOnce(getResponse([]))

    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [
        { field: 'page', operator: 'gt', value: 1 },
        { field: 'page', operator: 'gte', value: 2 },
        { field: 'page', operator: 'lt', value: 10.5 },
        { field: 'page', operator: 'lte', value: 9 },
        { field: 'draft', operator: 'eq', value: false },
        { field: 'lang', operator: 'ne', value: 'fr' },
      ],
    })

    expect(graphqlQuery(1)).toContain(
      'where: {operator: And, operands: [' +
        '{operator: GreaterThan, path: ["_mol_n_page"], valueNumber: 1}, ' +
        '{operator: GreaterThanEqual, path: ["_mol_n_page"], valueNumber: 2}, ' +
        '{operator: LessThan, path: ["_mol_n_page"], valueNumber: 10.5}, ' +
        '{operator: LessThanEqual, path: ["_mol_n_page"], valueNumber: 9}, ' +
        '{operator: Equal, path: ["_mol_b_draft"], valueBoolean: false}, ' +
        '{operator: And, operands: [{operator: Equal, path: ["_mol_keys"], valueText: "lang"}, ' +
        '{operator: NotEqual, path: ["_mol_s_lang"], valueText: "fr"}]}]}',
    )
  })

  it('filters in with an Or over the typed property of each value', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_ref', '_mol_n_ref'] })),
      )
      .mockResolvedValueOnce(getResponse([]))

    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'ref', operator: 'in', value: ['a', 2, 'a'] }],
    })

    expect(graphqlQuery(1)).toContain(
      'where: {operator: Or, operands: [{operator: Equal, path: ["_mol_s_ref"], valueText: "a"}, ' +
        '{operator: Equal, path: ["_mol_n_ref"], valueNumber: 2}]}',
    )
  })

  it('answers [] without a search for an empty in list', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))

    const results = await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'ref', operator: 'in', value: [] }],
    })

    expect(results).toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('re-reads the schema once for a property it has not seen, then answers [] when no record has it', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))

    const results = await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'userId', operator: 'eq', value: 'u1' }],
    })

    expect(results).toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(call(1).url).toBe('http://localhost:8080/v1/schema/Mol_docs')
  })

  it('uses a property another process added since the schema was cached', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(getResponse([]))
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_userId'] })),
      )
      .mockResolvedValueOnce(getResponse([]))

    await store.query({ collection: 'docs', embedding: [1] })
    await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'userId', operator: 'eq', value: 'u1' }],
    })

    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(graphqlQuery(3)).toContain('path: ["_mol_s_userId"]')
  })

  it('filters ne on key presence alone when no record has that value type', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(
        getResponse([
          storedObject('has', { distance: 0, metadata: { lang: 3 } }),
          storedObject('missing', { distance: 0, metadata: {} }),
        ]),
      )

    const results = await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'lang', operator: 'ne', value: 'fr' }],
    })

    expect(graphqlQuery(2)).toContain(
      'where: {operator: Equal, path: ["_mol_keys"], valueText: "lang"}',
    )
    expect(results.map((result) => result.record.id)).toEqual(['has'])
  })

  it('re-checks results against the stored metadata exactly', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(200, classSchema({ dimension: 1, properties: [...BASE, '_mol_s_userId'] })),
      )
      .mockResolvedValueOnce(
        getResponse([
          storedObject('exact', { distance: 0, metadata: { userId: 'u1' } }),
          // `field` tokenization trims whitespace, so Weaviate can return this one.
          storedObject('padded', { distance: 0, metadata: { userId: ' u1 ' } }),
        ]),
      )

    const results = await store.query({
      collection: 'docs',
      embedding: [1],
      filter: [{ field: 'userId', operator: 'eq', value: 'u1' }],
    })

    expect(results.map((result) => result.record.id)).toEqual(['exact'])
  })

  it('refuses an unsupported operator instead of returning every record', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))

    await expect(
      store.query({
        collection: 'docs',
        embedding: [1],
        filter: [{ field: 'x', operator: 'like', value: 'a' } as never],
      }),
    ).rejects.toThrow('Unsupported filter operator: "like"')
  })

  it.each([
    ['an object eq value', { field: 'x', operator: 'eq', value: { a: 1 } }],
    ['a NaN range value', { field: 'x', operator: 'gt', value: Number.NaN }],
    ['a non-array in value', { field: 'x', operator: 'in', value: 'a' }],
  ])('refuses %s', async (_label, filter) => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))

    await expect(
      store.query({ collection: 'docs', embedding: [1], filter: [filter as never] }),
    ).rejects.toThrow(TypeError)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws WeaviateApiError (graphql_error) and tracks GraphQL errors', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 1 }))).mockResolvedValueOnce(
      json(200, {
        data: { Get: { Mol_docs: null } },
        errors: [{ message: "vector lengths don't match: 2 vs 1", path: ['Get', 'Mol_docs'] }],
      }),
    )

    const error = await store
      .query({ collection: 'docs', embedding: [1, 2] })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateApiError)
    expect(error).toMatchObject({
      status: 200,
      code: WEAVIATE_GRAPHQL_ERROR_CODE,
      body: { messages: ["vector lengths don't match: 2 vs 1"] },
    })
    expect((error as Error).message).toBe(
      "Weaviate GraphQL error: vector lengths don't match: 2 vs 1",
    )
    expectTracked('query', 'WeaviateGraphQLError')
  })

  it("throws and tracks a 401 with Weaviate's message", async () => {
    mockFetch.mockResolvedValueOnce(json(401, { message: 'anonymous access not enabled' }))

    const error = await store
      .query({ collection: 'docs', embedding: [1] })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateApiError)
    expect(error).toMatchObject({ status: 401, code: 'unauthorized' })
    expect((error as Error).message).toBe('Weaviate API error 401: anonymous access not enabled')
    expectTracked('query', 'WeaviateHttp401')
  })

  it('throws and tracks a result without a distance', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(getResponse([storedObject('a')]))

    await expect(store.query({ collection: 'docs', embedding: [1] })).rejects.toThrow(
      'Unexpected Weaviate response for query',
    )
    expectTracked('query', 'WeaviateUnexpectedResponse')
  })

  it('throws when the collection was never created', async () => {
    mockFetch.mockResolvedValueOnce(json(404))

    await expect(store.query({ collection: 'docs', embedding: [1] })).rejects.toThrow(
      'does not exist — call createCollection',
    )
  })

  it('returns [] for topK 0 without dialing, and refuses an invalid topK', async () => {
    await expect(store.query({ collection: 'docs', embedding: [1], topK: 0 })).resolves.toEqual([])
    await expect(store.query({ collection: 'docs', embedding: [1], topK: -1 })).rejects.toThrow(
      TypeError,
    )
    await expect(store.query({ collection: 'docs', embedding: [1], topK: 2.5 })).rejects.toThrow(
      TypeError,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a query embedding that is not finite numbers', async () => {
    await expect(store.query({ collection: 'docs', embedding: [1, Number.NaN] })).rejects.toThrow(
      'Query embedding must be an array of finite numbers.',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// fetch / delete
// ---------------------------------------------------------------------------

describe('fetch()', () => {
  it('returns [] for no ids without dialing', async () => {
    await expect(store.fetch({ collection: 'docs', ids: [] })).resolves.toEqual([])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('fetches by object id and returns records in the order first requested', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(
        getResponse([
          storedObject('b', { vector: [2], metadata: { n: 1 } }),
          storedObject('a', { vector: [1], content: 'A' }),
        ]),
      )

    const records = await store.fetch({ collection: 'docs', ids: ['a', 'missing', 'b', 'a'] })

    const [a, missing, b] = ['a', 'missing', 'b'].map(toWeaviateObjectId)
    expect(graphqlQuery(1)).toBe(
      '{ Get { Mol_docs(where: {operator: Or, operands: [' +
        `{operator: Equal, path: ["id"], valueText: "${a}"}, ` +
        `{operator: Equal, path: ["id"], valueText: "${missing}"}, ` +
        `{operator: Equal, path: ["id"], valueText: "${b}"}]}, limit: 3) ` +
        '{ _mol_id _mol_content _mol_metadata _additional { id vector } } } }',
    )
    expect(records).toEqual([
      { id: 'a', embedding: [1], content: 'A' },
      { id: 'b', embedding: [2], metadata: { n: 1 } },
    ])
  })

  it('uses a single Equal for one id', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(getResponse([]))

    await store.fetch({ collection: 'docs', ids: ['a'] })

    expect(graphqlQuery(1)).toContain(
      `where: {operator: Equal, path: ["id"], valueText: "${toWeaviateObjectId('a')}"}, limit: 1`,
    )
  })

  it('fetches 100 ids per request', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(getResponse([]))
      .mockResolvedValueOnce(getResponse([]))

    await store.fetch({ collection: 'docs', ids: Array.from({ length: 150 }, (_, i) => `r${i}`) })

    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(graphqlQuery(1)).toContain('limit: 100')
    expect(graphqlQuery(2)).toContain('limit: 50')
  })

  it('returns [] for a collection that does not exist', async () => {
    mockFetch.mockResolvedValueOnce(json(404))

    await expect(store.fetch({ collection: 'docs', ids: ['a'] })).resolves.toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

describe('delete()', () => {
  it('does nothing for no ids', async () => {
    await store.delete({ collection: 'docs', ids: [] })

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('deletes by object id through the batch-delete API', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(200, { results: { matches: 2, successful: 2, failed: 0 } }))

    await store.delete({ collection: 'docs', ids: ['a', 'b', 'a'] })

    expect(call(1)).toMatchObject({
      url: 'http://localhost:8080/v1/batch/objects',
      method: 'DELETE',
    })
    expect(call(1).body).toEqual({
      match: {
        class: 'Mol_docs',
        where: {
          operator: 'Or',
          operands: [
            { operator: 'Equal', path: ['id'], valueText: toWeaviateObjectId('a') },
            { operator: 'Equal', path: ['id'], valueText: toWeaviateObjectId('b') },
          ],
        },
      },
      output: 'minimal',
      dryRun: false,
    })
  })

  it('treats an omitted failed counter as zero', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, classSchema({ dimension: 1 })))
      .mockResolvedValueOnce(json(200, { results: { matches: 1, successful: 1 } }))

    await expect(store.delete({ collection: 'docs', ids: ['a'] })).resolves.toBeUndefined()
  })

  it('is a no-op for a collection that does not exist', async () => {
    mockFetch.mockResolvedValueOnce(json(404))

    await store.delete({ collection: 'docs', ids: ['a'] })

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws WeaviateApiError (batch_error) and tracks failed deletions', async () => {
    mockFetch.mockResolvedValueOnce(json(200, classSchema({ dimension: 1 }))).mockResolvedValueOnce(
      json(200, {
        results: {
          matches: 1,
          failed: 1,
          objects: [
            {
              id: toWeaviateObjectId('a'),
              status: 'FAILED',
              errors: { error: [{ message: 'shard read-only' }] },
            },
          ],
        },
      }),
    )

    const error = await store
      .delete({ collection: 'docs', ids: ['a'] })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WeaviateApiError)
    expect(error).toMatchObject({
      code: WEAVIATE_BATCH_ERROR_CODE,
      body: { messages: ['shard read-only'] },
    })
    expectTracked('delete', 'WeaviateBatchError')
  })
})

describe('weaviateErrorCode()', () => {
  it.each([
    [400, 'bad_request'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [422, 'unprocessable'],
    [429, 'rate_limited'],
    [503, 'server_error'],
    [418, 'http_418'],
  ])('maps %s to %s', (status, code) => {
    expect(weaviateErrorCode(status)).toBe(code)
  })
})
