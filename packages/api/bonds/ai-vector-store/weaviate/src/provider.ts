/**
 * Weaviate implementation of `AIVectorStoreProvider`, over Weaviate's REST and
 * GraphQL APIs with the global `fetch` (no client library).
 *
 * Each molecule collection is one Weaviate class (`vectorizer: 'none'`, one
 * HNSW vector index) named by `toWeaviateClassName`. Record ids are mapped to
 * UUIDv5 object ids (see `toWeaviateObjectId`); the original id, `content` and
 * metadata are stored as object properties (see the mapping module).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when provider.js is imported directly.
import './secrets.js'

import type {
  AIVectorStoreProvider,
  CreateCollectionParams,
  VectorDeleteParams,
  VectorFetchParams,
  VectorQueryParams,
  VectorRecord,
  VectorRecordInput,
  VectorSearchResult,
  VectorUpsertParams,
} from '@molecule/api-ai-vector-store'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  field,
  isRecord,
  messagesIn,
  trackWeaviateFailure,
  weaviateGraphQL,
  type WeaviateRequest,
  weaviateRequest,
  type WeaviateResponse,
  weaviateResponseError,
  type WeaviateTarget,
} from './client.js'
import { WEAVIATE_BATCH_ERROR_CODE, WeaviateApiError } from './errors.js'
import { buildWhere, objectIdsWhere, passesFilters, whereToGraphQL } from './filters.js'
import { graphqlArguments, graphqlName } from './graphql.js'
import { assertClassPrefix } from './identifier.js'
import {
  BASE_PROPERTIES,
  type ClassInfo,
  collectionDescription,
  normalizeScore,
  parseClassInfo,
  RECORD_FIELDS,
  scalarPropertyDefinition,
  type ScalarType,
  toObjectProperties,
  toVectorRecord,
  toWeaviateDistance,
} from './mapping.js'
import {
  DEFAULT_CLASS_PREFIX,
  fromWeaviateClassName,
  toWeaviateClassName,
  toWeaviateObjectId,
} from './names.js'
import type { WeaviateConfig } from './types.js'

/**
 * Weaviate's default base URL — a local Weaviate
 * (`docker run -p 8080:8080 cr.weaviate.io/semitechnologies/weaviate`).
 * Override with `WEAVIATE_URL` (or `WEAVIATE_BASE_URL`), or `createProvider({ url })`.
 */
export const WEAVIATE_DEFAULT_BASE_URL = 'http://localhost:8080'

/** Objects per batch request (upsert, fetch, delete). */
const BATCH_SIZE = 100

/** Default per-request timeout in milliseconds. */
const DEFAULT_TIMEOUT_MS = 30_000

/** Statuses with which Weaviate refuses to create a class or property that already exists. */
const ALREADY_EXISTS_STATUSES = [400, 409, 422] as const

/**
 * Whether a host is a Weaviate Cloud cluster, which always requires an API key.
 *
 * @param hostname - The URL's hostname.
 * @returns `true` for `*.weaviate.cloud` and `*.weaviate.network`.
 */
const isWeaviateCloudHost = (hostname: string): boolean =>
  hostname.endsWith('.weaviate.cloud') || hostname.endsWith('.weaviate.network')

/**
 * Emits `bond.failure` for a failure detected by the bond itself and returns
 * the error to throw.
 *
 * @param operation - The provider operation.
 * @param name - The telemetry error class.
 * @param error - The error to throw.
 * @returns `error`, for `throw failure(...)`.
 */
function failure<E extends Error>(operation: string, name: string, error: E): E {
  trackWeaviateFailure(operation, name)
  return error
}

/**
 * Resolves where to send a request. Read on EVERY call — never at import time —
 * so `WEAVIATE_URL` / `WEAVIATE_API_KEY` resolved into `process.env` after this
 * module loads (a secrets bond resolving at startup) are used on the next call.
 *
 * @param config - Explicit provider configuration (wins over the environment).
 * @param operation - The provider operation, for telemetry.
 * @returns The request target.
 * @throws {TypeError} when the URL is not an http(s) URL, or embeds credentials.
 * @throws {Error} `config.notConfigured` (503) when a Weaviate Cloud URL has no API key.
 */
function resolveTarget(config: WeaviateConfig, operation: string): WeaviateTarget {
  const raw =
    config.url ||
    process.env.WEAVIATE_URL ||
    process.env.WEAVIATE_BASE_URL ||
    WEAVIATE_DEFAULT_BASE_URL
  let url: URL | undefined
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: reported below as the invalid-URL error, without echoing the value.
    url = undefined
  }
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password
  ) {
    throw failure(
      operation,
      'WeaviateInvalidUrl',
      new TypeError(
        'The Weaviate URL (WEAVIATE_URL, WEAVIATE_BASE_URL or config.url) must be an http(s) URL ' +
          'without credentials, e.g. http://localhost:8080 or ' +
          'https://abc123.c0.europe-west3.gcp.weaviate.cloud. Put the key in WEAVIATE_API_KEY.',
      ),
    )
  }

  const apiKey = config.apiKey || process.env.WEAVIATE_API_KEY || undefined
  if (!apiKey && isWeaviateCloudHost(url.hostname)) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured' instead
    // of an opaque Weaviate Cloud 401 from an unauthenticated request.
    throw failure(
      operation,
      'WeaviateNotConfigured',
      configNotConfiguredError('WEAVIATE_API_KEY', 'Weaviate Cloud vector search'),
    )
  }

  return {
    baseUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, '').replace(/\/v1$/, ''),
    origin: url.origin,
    apiKey,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
}

/**
 * Builds the error for a 2xx Weaviate response whose body is not the
 * documented shape, after emitting `bond.failure`.
 *
 * @param operation - The provider operation.
 * @param what - What was wrong, for the message.
 * @returns The error to throw.
 */
function unexpectedResponse(operation: string, what: string): Error {
  return failure(
    operation,
    'WeaviateUnexpectedResponse',
    new Error(`Unexpected Weaviate response for ${operation}: ${what}.`),
  )
}

/**
 * Checks that an embedding is an array of finite numbers. A NaN or a value that
 * only claims to be a number can be neither sent as JSON nor written into a
 * GraphQL query.
 *
 * @param embedding - The embedding to check.
 * @param what - What it belongs to, for the message.
 * @throws {TypeError} when it is not an array of finite numbers.
 */
function assertEmbedding(embedding: unknown, what: string): void {
  if (
    !Array.isArray(embedding) ||
    !embedding.every((value) => typeof value === 'number' && Number.isFinite(value))
  ) {
    throw new TypeError(`${what} must be an array of finite numbers.`)
  }
}

/**
 * Checks that every id is a string.
 *
 * @param ids - The ids to check.
 * @throws {TypeError} when an id is not a string.
 */
function assertIds(ids: readonly unknown[]): void {
  if (!ids.every((id) => typeof id === 'string')) {
    throw new TypeError('Record ids must be strings.')
  }
}

/**
 * Splits a list into consecutive chunks.
 *
 * @param items - The list.
 * @param size - The chunk size.
 * @returns The chunks, in order.
 */
function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = []
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size))
  return result
}

/**
 * Creates a Weaviate vector store provider. Nothing is read or dialed here:
 * the URL and API key are resolved on each call, so this never throws at
 * startup for a missing secret.
 *
 * @param config - Weaviate configuration; omitted fields fall back to the environment and defaults.
 * @returns An `AIVectorStoreProvider` backed by Weaviate.
 * @throws {TypeError} when `config.classPrefix` is not a valid class-name prefix.
 */
export function createProvider(config: WeaviateConfig = {}): AIVectorStoreProvider {
  const prefix = config.classPrefix ?? DEFAULT_CLASS_PREFIX
  assertClassPrefix(prefix)
  const defaultMetric = config.defaultMetric ?? 'cosine'
  /** Class info per molecule collection name, so `query` reads the schema once. */
  const classes = new Map<string, ClassInfo>()

  const className = (collection: string): string => toWeaviateClassName(collection, prefix)
  const schemaPath = (collection: string): string =>
    `/v1/schema/${encodeURIComponent(className(collection))}`

  const send = (request: WeaviateRequest): Promise<WeaviateResponse> =>
    weaviateRequest(resolveTarget(config, request.operation), request)

  const graphql = (operation: string, query: string): Promise<unknown> =>
    weaviateGraphQL(resolveTarget(config, operation), operation, query)

  /**
   * Reads a collection's class definition and caches it.
   *
   * @param operation - The provider operation, for telemetry.
   * @param collection - Molecule collection name.
   * @returns The class info, or `undefined` when the class does not exist.
   */
  const loadClass = async (
    operation: string,
    collection: string,
  ): Promise<ClassInfo | undefined> => {
    const response = await send({
      operation,
      method: 'GET',
      path: schemaPath(collection),
      expectedStatuses: [404],
    })
    if (response.status === 404) {
      classes.delete(collection)
      return undefined
    }
    const info = parseClassInfo(response.data)
    if (!info) throw unexpectedResponse(operation, 'the class definition is not an object')
    classes.set(collection, info)
    return info
  }

  /**
   * Reads a collection's class definition, throwing when it does not exist.
   *
   * @param operation - The provider operation, for telemetry.
   * @param collection - Molecule collection name.
   * @returns The class info.
   * @throws {Error} when the collection was never created.
   */
  const requireFreshClass = async (operation: string, collection: string): Promise<ClassInfo> => {
    const info = await loadClass(operation, collection)
    if (info) return info
    throw failure(
      operation,
      'WeaviateCollectionNotFound',
      new Error(
        `Weaviate collection ${JSON.stringify(collection)} (class ${className(collection)}) does ` +
          'not exist — call createCollection({ name, dimension }) first.',
      ),
    )
  }

  /**
   * Returns a collection's cached class info, reading it on first use.
   *
   * @param operation - The provider operation, for telemetry.
   * @param collection - Molecule collection name.
   * @returns The class info.
   * @throws {Error} when the collection was never created.
   */
  const requireClass = async (operation: string, collection: string): Promise<ClassInfo> =>
    classes.get(collection) ?? requireFreshClass(operation, collection)

  /**
   * Checks an existing class against a create request.
   *
   * @param existing - The existing class.
   * @param params - The create request.
   * @throws {Error} when the class records a different dimension.
   */
  const acceptExisting = (existing: ClassInfo, params: CreateCollectionParams): void => {
    if (existing.dimension !== undefined && existing.dimension !== params.dimension) {
      throw new Error(
        `Weaviate collection ${JSON.stringify(params.name)} already exists with dimension ` +
          `${existing.dimension}, cannot recreate with dimension ${params.dimension}. Use a new ` +
          'collection name, or deleteCollection() and re-embed the corpus.',
      )
    }
  }

  /**
   * Adds the filterable metadata properties a write needs and the class lacks,
   * tolerating a concurrent writer adding the same property first.
   *
   * @param operation - The provider operation, for telemetry.
   * @param collection - Molecule collection name.
   * @param info - The class info read for this write.
   * @param needed - Property names mapped to their types.
   */
  const ensureProperties = async (
    operation: string,
    collection: string,
    info: ClassInfo,
    needed: ReadonlyMap<string, ScalarType>,
  ): Promise<void> => {
    let current = info
    for (const [name, type] of needed) {
      if (current.properties.has(name)) continue
      const response = await send({
        operation,
        method: 'POST',
        path: `${schemaPath(collection)}/properties`,
        body: scalarPropertyDefinition(name, type),
        expectedStatuses: ALREADY_EXISTS_STATUSES,
      })
      if (response.status < 300) {
        current.properties.add(name)
        continue
      }
      // Refused: fine only if another writer added it in the meantime.
      current = await requireFreshClass(operation, collection)
      if (!current.properties.has(name)) throw weaviateResponseError(operation, response)
    }
  }

  /**
   * Reads one GraphQL `Get` result list.
   *
   * @param operation - The provider operation, for telemetry.
   * @param collection - Molecule collection name.
   * @param args - The `Get` arguments.
   * @param additional - The `_additional` fields to select.
   * @returns The result objects.
   */
  const getObjects = async (
    operation: string,
    collection: string,
    args: Parameters<typeof graphqlArguments>[0],
    additional: string,
  ): Promise<unknown[]> => {
    const name = graphqlName(className(collection))
    const data = await graphql(
      operation,
      `{ Get { ${name}${graphqlArguments(args)} { ${RECORD_FIELDS} _additional { ${additional} } } } }`,
    )
    const objects = field(field(data, 'Get'), name)
    if (!Array.isArray(objects))
      throw unexpectedResponse(operation, `data.Get.${name} is not a list`)
    return objects
  }

  return {
    name: 'weaviate',

    /**
     * Create a collection: a Weaviate class with no vectorizer, one HNSW index
     * using the metric's distance, and the dimension recorded in its
     * description. Idempotent: an existing class with the same dimension (or
     * none recorded) is a no-op and keeps its own distance; a different
     * dimension throws.
     *
     * @param params - Collection creation parameters.
     * @throws {Error} if the collection exists with a different dimension.
     */
    async createCollection(params: CreateCollectionParams): Promise<void> {
      const operation = 'createCollection'
      if (!Number.isInteger(params.dimension) || params.dimension <= 0) {
        throw new TypeError('Collection dimension must be a positive integer.')
      }
      const existing = await loadClass(operation, params.name)
      if (existing) {
        acceptExisting(existing, params)
        return
      }

      const distance = toWeaviateDistance(params.metric ?? defaultMetric)
      const created = await send({
        operation,
        method: 'POST',
        path: '/v1/schema',
        body: {
          class: className(params.name),
          description: collectionDescription(params.name, params.dimension),
          vectorizer: 'none',
          vectorIndexType: 'hnsw',
          vectorIndexConfig: { distance },
          properties: BASE_PROPERTIES,
        },
        expectedStatuses: ALREADY_EXISTS_STATUSES,
      })
      if (created.status >= 300) {
        // Refused: fine only if it was created concurrently — same rule as above.
        const raced = await loadClass(operation, params.name)
        if (!raced) throw weaviateResponseError(operation, created)
        acceptExisting(raced, params)
        return
      }
      classes.set(params.name, {
        distance,
        dimension: params.dimension,
        properties: new Set(BASE_PROPERTIES.map((property) => property.name)),
      })
    },

    /**
     * Delete a collection's class and all its objects. No-op if it does not exist.
     *
     * @param name - Name of the collection to delete.
     */
    async deleteCollection(name: string): Promise<void> {
      await send({
        operation: 'deleteCollection',
        method: 'DELETE',
        path: schemaPath(name),
        expectedStatuses: [404],
      })
      classes.delete(name)
    },

    /**
     * List collections: the classes carrying the class prefix, decoded back to
     * collection names. Other classes on the cluster are ignored.
     *
     * @returns Collection names, sorted.
     */
    async listCollections(): Promise<string[]> {
      const operation = 'listCollections'
      const { data } = await send({ operation, method: 'GET', path: '/v1/schema' })
      const list = isRecord(data) ? (data.classes ?? []) : undefined
      if (!Array.isArray(list)) throw unexpectedResponse(operation, 'classes is not a list')
      return list
        .map((entry: unknown) => field(entry, 'class'))
        .filter((name): name is string => typeof name === 'string')
        .map((name) => fromWeaviateClassName(name, prefix))
        .filter((name): name is string => name !== undefined)
        .sort()
    },

    /**
     * Upsert records through the batch API, 100 objects per request. Every
     * record is validated (embedding length against the recorded dimension
     * included) before anything is written; a repeated id keeps its last
     * record. An upsert replaces the whole object, metadata included.
     *
     * @param params - Upsert parameters including collection and records.
     * @throws {Error} if the collection does not exist or an embedding has the wrong length.
     * @throws {WeaviateApiError} (`code: 'batch_error'`) if Weaviate rejects any object.
     */
    async upsert(params: VectorUpsertParams): Promise<void> {
      if (params.records.length === 0) return
      const operation = 'upsert'
      const latest = new Map<string, VectorRecordInput>()
      for (const record of params.records) {
        assertIds([record.id])
        assertEmbedding(record.embedding, `Embedding for record "${record.id}"`)
        latest.set(record.id, record)
      }

      // Read fresh, never from cache: writing to a class deleted elsewhere would
      // let Weaviate's auto-schema recreate it with default settings.
      const info = await requireFreshClass(operation, params.collection)
      if (info.dimension !== undefined) {
        for (const record of latest.values()) {
          if (record.embedding.length !== info.dimension) {
            throw new Error(
              `Embedding for record "${record.id}" has length ${record.embedding.length}, ` +
                `expected ${info.dimension} for collection "${params.collection}"`,
            )
          }
        }
      }

      const cls = className(params.collection)
      const needed = new Map<string, ScalarType>()
      const recordIds = new Map<string, string>()
      const objects = [...latest.values()].map((record) => {
        const { properties, scalars } = toObjectProperties(record)
        for (const [name, type] of scalars) needed.set(name, type)
        const id = toWeaviateObjectId(record.id)
        recordIds.set(id, record.id)
        return { class: cls, id, vector: record.embedding, properties }
      })
      await ensureProperties(operation, params.collection, info, needed)

      for (const batch of chunks(objects, BATCH_SIZE)) {
        const response = await send({
          operation,
          method: 'POST',
          path: '/v1/batch/objects',
          body: { objects: batch },
        })
        if (!Array.isArray(response.data)) {
          throw unexpectedResponse(operation, 'the batch result is not a list')
        }
        const messages = response.data.flatMap((item: unknown) => {
          const errors = messagesIn(field(field(field(item, 'result'), 'errors'), 'error'))
          const objectId = field(item, 'id')
          const recordId = typeof objectId === 'string' ? recordIds.get(objectId) : undefined
          return errors.map((message) =>
            recordId === undefined ? message : `record ${JSON.stringify(recordId)}: ${message}`,
          )
        })
        if (messages.length > 0) {
          throw failure(
            operation,
            'WeaviateBatchError',
            new WeaviateApiError(
              response.status,
              { messages },
              response.text,
              WEAVIATE_BATCH_ERROR_CODE,
            ),
          )
        }
      }
    },

    /**
     * Query for the most similar objects with a GraphQL `nearVector` search,
     * metadata filters applied by Weaviate (and re-checked exactly).
     *
     * @param params - Query parameters including embedding, topK, filters and minScore.
     * @returns Results sorted by normalized score (highest first).
     * @throws {Error} if the collection does not exist.
     */
    async query(params: VectorQueryParams): Promise<VectorSearchResult[]> {
      const operation = 'query'
      assertEmbedding(params.embedding, 'Query embedding')
      const topK = params.topK ?? 10
      if (!Number.isInteger(topK) || topK < 0) {
        throw new TypeError('topK must be a non-negative integer.')
      }
      if (topK === 0) return []

      const filters = params.filter ?? []
      let info = await requireClass(operation, params.collection)
      let plan = buildWhere(filters, info.properties)
      if (plan.missingProperties) {
        // Another process may have added the property since the schema was read.
        info = await requireFreshClass(operation, params.collection)
        plan = buildWhere(filters, info.properties)
      }
      if (plan.empty) return []

      const objects = await getObjects(
        operation,
        params.collection,
        {
          nearVector: { vector: params.embedding },
          limit: topK,
          where: plan.where && whereToGraphQL(plan.where),
        },
        'id distance vector',
      )

      const results: VectorSearchResult[] = []
      for (const object of objects) {
        const record = toVectorRecord(object)
        const distance = field(field(object, '_additional'), 'distance')
        if (!record || typeof distance !== 'number') {
          throw unexpectedResponse(operation, 'a result has no id or distance')
        }
        const score = normalizeScore(distance, info.distance)
        if (params.minScore !== undefined && score < params.minScore) continue
        if (filters.length > 0 && !passesFilters(record.metadata, filters)) continue
        results.push({ record, score })
      }
      return results.sort((a, b) => b.score - a.score)
    },

    /**
     * Fetch records by id, 100 per GraphQL request. Missing ids are omitted;
     * a repeated id is returned once; a missing collection yields `[]`.
     *
     * @param params - Fetch parameters including collection and IDs.
     * @returns The found records, in the order first requested.
     */
    async fetch(params: VectorFetchParams): Promise<VectorRecord[]> {
      if (params.ids.length === 0) return []
      const operation = 'fetch'
      assertIds(params.ids)
      if (!classes.has(params.collection) && !(await loadClass(operation, params.collection))) {
        return []
      }

      const ids = [...new Set(params.ids)]
      const found = new Map<string, VectorRecord>()
      for (const batch of chunks(ids, BATCH_SIZE)) {
        const objects = await getObjects(
          operation,
          params.collection,
          {
            where: whereToGraphQL(objectIdsWhere(batch.map(toWeaviateObjectId))),
            limit: batch.length,
          },
          'id vector',
        )
        for (const object of objects) {
          const record = toVectorRecord(object)
          if (!record) throw unexpectedResponse(operation, 'a result has no id')
          found.set(record.id, record)
        }
      }
      return ids.flatMap((id) => {
        const record = found.get(id)
        return record ? [record] : []
      })
    },

    /**
     * Delete records by id through the batch-delete API, 100 per request.
     * Missing ids are ignored; a missing collection is a no-op.
     *
     * @param params - Delete parameters including collection and IDs.
     * @throws {WeaviateApiError} (`code: 'batch_error'`) if Weaviate fails to delete any object.
     */
    async delete(params: VectorDeleteParams): Promise<void> {
      if (params.ids.length === 0) return
      const operation = 'delete'
      assertIds(params.ids)
      if (!classes.has(params.collection) && !(await loadClass(operation, params.collection))) {
        return
      }

      const objectIds = [...new Set(params.ids)].map(toWeaviateObjectId)
      for (const batch of chunks(objectIds, BATCH_SIZE)) {
        const response = await send({
          operation,
          method: 'DELETE',
          path: '/v1/batch/objects',
          body: {
            match: { class: className(params.collection), where: objectIdsWhere(batch) },
            output: 'minimal',
            dryRun: false,
          },
        })
        if (!isRecord(response.data)) {
          throw unexpectedResponse(operation, 'the batch-delete result is not an object')
        }
        const results = response.data.results
        // Weaviate omits zero counters from the JSON, so a missing `failed` means none failed.
        const reported = field(results, 'failed')
        const failed = typeof reported === 'number' ? reported : 0
        if (failed > 0) {
          const objects = field(results, 'objects')
          const messages = Array.isArray(objects)
            ? objects.flatMap((item: unknown) => messagesIn(field(field(item, 'errors'), 'error')))
            : []
          throw failure(
            operation,
            'WeaviateBatchError',
            new WeaviateApiError(
              response.status,
              {
                messages: messages.length > 0 ? messages : [`${failed} object(s) failed to delete`],
              },
              response.text,
              WEAVIATE_BATCH_ERROR_CODE,
            ),
          )
        }
      }
    },
  }
}

/**
 * The default Weaviate provider, configured from the environment
 * (`WEAVIATE_URL`, `WEAVIATE_API_KEY`) on each call. Safe to import anywhere on
 * the server: nothing is read or dialed until the first operation.
 */
export const provider: AIVectorStoreProvider = createProvider()
