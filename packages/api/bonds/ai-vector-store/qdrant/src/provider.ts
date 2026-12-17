/**
 * Qdrant implementation of `AIVectorStoreProvider`, over Qdrant's REST API with
 * the global `fetch` (no SDK).
 *
 * Each molecule collection is one Qdrant collection with a single unnamed
 * vector. Record ids are mapped to UUIDv5 point ids (see `toQdrantPointId`);
 * the original id and `content` are stored in the point payload beside the
 * metadata.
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
  VectorSearchResult,
  VectorUpsertParams,
} from '@molecule/api-ai-vector-store'
import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  QDRANT_BOND_ID,
  type QdrantRequest,
  qdrantRequest,
  type QdrantResponse,
  type QdrantTarget,
} from './client.js'
import {
  buildQdrantFilter,
  type CollectionVectors,
  CONTENT_KEY,
  field,
  ID_KEY,
  normalizeScore,
  parseCollectionVectors,
  parsePoints,
  type QdrantDistance,
  type QdrantPoint,
  toQdrantDistance,
  toVectorRecord,
} from './mapping.js'
import { toQdrantPointId } from './point-id.js'
import type { QdrantConfig } from './types.js'

/**
 * Qdrant's default REST endpoint — a local Qdrant (`docker run -p 6333:6333 qdrant/qdrant`).
 * Override with `QDRANT_URL` (or `QDRANT_BASE_URL`), or `createProvider({ url })`.
 */
export const QDRANT_DEFAULT_BASE_URL = 'http://localhost:6333'

/** Points per upsert request — keeps each request far below Qdrant's 32 MB body limit. */
const UPSERT_BATCH_SIZE = 100

/** Default per-request timeout in milliseconds. */
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Whether a host is a Qdrant Cloud cluster, which always requires an API key.
 *
 * @param hostname - The URL's hostname.
 * @returns `true` for `*.cloud.qdrant.io`.
 */
const isQdrantCloudHost = (hostname: string): boolean => hostname.endsWith('.cloud.qdrant.io')

/**
 * Emits `bond.failure` for a configuration problem and returns the error to throw.
 *
 * @param operation - The provider operation that needed the configuration.
 * @param name - The telemetry error class.
 * @param error - The error to throw.
 * @returns `error`, for `throw configFailure(...)`.
 */
function configFailure(operation: string, name: string, error: Error): Error {
  trackBondFailure({ bond: QDRANT_BOND_ID, operation, error: { name } })
  return error
}

/**
 * Resolves where to send a request. Read on EVERY call — never at import time —
 * so `QDRANT_URL` / `QDRANT_API_KEY` resolved into `process.env` after this
 * module loads (a secrets bond resolving at startup) are used on the next call.
 *
 * @param config - Explicit provider configuration (wins over the environment).
 * @param operation - The provider operation, for telemetry.
 * @returns The request target.
 * @throws {TypeError} when the URL is not an http(s) URL.
 * @throws {Error} `config.notConfigured` (503) when a Qdrant Cloud URL has no API key.
 */
function resolveTarget(config: QdrantConfig, operation: string): QdrantTarget {
  const raw =
    config.url || process.env.QDRANT_URL || process.env.QDRANT_BASE_URL || QDRANT_DEFAULT_BASE_URL
  let url: URL | undefined
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: reported below as the invalid-URL error, without echoing the value.
    url = undefined
  }
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw configFailure(
      operation,
      'QdrantInvalidUrl',
      new TypeError(
        'The Qdrant URL (QDRANT_URL, QDRANT_BASE_URL or config.url) must be an http(s) URL with ' +
          'its port, e.g. http://localhost:6333 or https://xyz.eu-central.aws.cloud.qdrant.io:6333.',
      ),
    )
  }

  const apiKey = config.apiKey || process.env.QDRANT_API_KEY || undefined
  if (!apiKey && isQdrantCloudHost(url.hostname)) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured' instead
    // of an opaque Qdrant Cloud 401 from an unauthenticated request.
    throw configFailure(
      operation,
      'QdrantNotConfigured',
      configNotConfiguredError('QDRANT_API_KEY', 'Qdrant Cloud vector search'),
    )
  }

  return {
    baseUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, ''),
    origin: url.origin,
    apiKey,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
}

/**
 * Builds the error for a 2xx Qdrant response whose body is not the documented
 * shape, after emitting `bond.failure`.
 *
 * @param operation - The provider operation.
 * @param what - What was missing, for the message.
 * @returns The error to throw.
 */
function unexpectedResponse(operation: string, what: string): Error {
  trackBondFailure({
    bond: QDRANT_BOND_ID,
    operation,
    error: { name: 'QdrantUnexpectedResponse' },
  })
  return new Error(`Unexpected Qdrant response for ${operation}: ${what}.`)
}

/**
 * Creates a Qdrant vector store provider. Nothing is read or dialed here: the
 * URL and API key are resolved on each call, so this never throws at startup.
 *
 * @param config - Qdrant configuration; omitted fields fall back to the environment and defaults.
 * @returns An `AIVectorStoreProvider` backed by Qdrant.
 */
export function createProvider(config: QdrantConfig = {}): AIVectorStoreProvider {
  const prefix = config.collectionPrefix ?? ''
  const defaultMetric = config.defaultMetric ?? 'cosine'
  /** Distance per molecule collection name, so `query` reads collection info once. */
  const distances = new Map<string, QdrantDistance>()

  const qdrantName = (collection: string): string => `${prefix}${collection}`
  const collectionPath = (collection: string): string =>
    `/collections/${encodeURIComponent(qdrantName(collection))}`

  const send = (request: QdrantRequest): Promise<QdrantResponse> =>
    qdrantRequest(resolveTarget(config, request.operation), request)

  /**
   * Checks an existing collection against a create request and caches its distance.
   *
   * @param existing - The existing collection's vector parameters.
   * @param params - The create request.
   * @throws {Error} when the dimensions differ.
   */
  const acceptExisting = (existing: CollectionVectors, params: CreateCollectionParams): void => {
    if (existing.size !== params.dimension) {
      throw new Error(
        `Qdrant collection "${qdrantName(params.name)}" already exists with dimension ` +
          `${existing.size}, cannot recreate with dimension ${params.dimension}. Use a new ` +
          'collection name, or deleteCollection() and re-embed the corpus.',
      )
    }
    distances.set(params.name, existing.distance)
  }

  /**
   * Resolves a collection's distance, reading collection info on first use.
   *
   * @param operation - The provider operation, for telemetry.
   * @param collection - Molecule collection name.
   * @returns The collection's Qdrant distance.
   */
  const distanceOf = async (operation: string, collection: string): Promise<QdrantDistance> => {
    const cached = distances.get(collection)
    if (cached) return cached
    const { data } = await send({ operation, method: 'GET', path: collectionPath(collection) })
    const { distance } = parseCollectionVectors(data, qdrantName(collection))
    distances.set(collection, distance)
    return distance
  }

  /**
   * Reads the points array out of a response, throwing on an unexpected shape.
   *
   * @param operation - The provider operation, for telemetry.
   * @param value - The value expected to be the points array.
   * @param what - Where the array should have been, for the message.
   * @returns The points.
   */
  const pointsOf = (operation: string, value: unknown, what: string): QdrantPoint[] => {
    const points = parsePoints(value)
    if (!points) throw unexpectedResponse(operation, `${what} is not an array`)
    return points
  }

  return {
    name: 'qdrant',

    /**
     * Create a collection with one unnamed vector of `dimension` floats.
     * Idempotent: an existing collection with the same dimension is a no-op
     * (its own distance is kept); a different dimension throws.
     *
     * @param params - Collection creation parameters.
     * @throws {Error} if the collection exists with a different dimension.
     */
    async createCollection(params: CreateCollectionParams): Promise<void> {
      const operation = 'createCollection'
      const path = collectionPath(params.name)
      const name = qdrantName(params.name)

      const probe = await send({ operation, method: 'GET', path, expectedStatuses: [404] })
      if (probe.status !== 404) {
        acceptExisting(parseCollectionVectors(probe.data, name), params)
        return
      }

      const distance = toQdrantDistance(params.metric ?? defaultMetric)
      const created = await send({
        operation,
        method: 'PUT',
        path,
        body: { vectors: { size: params.dimension, distance } },
        expectedStatuses: [409],
      })
      if (created.status === 409) {
        // Created concurrently between the probe and the PUT: same rule as above.
        const { data } = await send({ operation, method: 'GET', path })
        acceptExisting(parseCollectionVectors(data, name), params)
        return
      }
      distances.set(params.name, distance)
    },

    /**
     * Delete a collection and all its points. No-op if it does not exist.
     *
     * @param name - Name of the collection to delete.
     */
    async deleteCollection(name: string): Promise<void> {
      await send({
        operation: 'deleteCollection',
        method: 'DELETE',
        path: collectionPath(name),
        expectedStatuses: [404],
      })
      distances.delete(name)
    },

    /**
     * List collections (only those carrying `collectionPrefix`, with it stripped).
     *
     * @returns Collection names, sorted.
     */
    async listCollections(): Promise<string[]> {
      const operation = 'listCollections'
      const { data } = await send({ operation, method: 'GET', path: '/collections' })
      const collections = field(field(data, 'result'), 'collections')
      if (!Array.isArray(collections)) {
        throw unexpectedResponse(operation, 'result.collections is not an array')
      }
      return collections
        .map((entry: unknown) => field(entry, 'name'))
        .filter((name): name is string => typeof name === 'string' && name.startsWith(prefix))
        .map((name) => name.slice(prefix.length))
        .sort()
    },

    /**
     * Upsert records, 100 points per request, waiting until each batch is
     * applied (`wait=true`) so a following `query` sees it. An upsert replaces
     * the whole point, payload included.
     *
     * @param params - Upsert parameters including collection and records.
     */
    async upsert(params: VectorUpsertParams): Promise<void> {
      if (params.records.length === 0) return
      const path = `${collectionPath(params.collection)}/points?wait=true`
      const points = params.records.map((record) => ({
        id: toQdrantPointId(record.id),
        vector: record.embedding,
        payload: {
          ...record.metadata,
          [ID_KEY]: record.id,
          ...(record.content !== undefined ? { [CONTENT_KEY]: record.content } : {}),
        },
      }))
      for (let i = 0; i < points.length; i += UPSERT_BATCH_SIZE) {
        await send({
          operation: 'upsert',
          method: 'PUT',
          path,
          body: { points: points.slice(i, i + UPSERT_BATCH_SIZE) },
        })
      }
    },

    /**
     * Query for the most similar points with Qdrant's Query API
     * (`POST /collections/{name}/points/query`, Qdrant 1.10+).
     *
     * @param params - Query parameters including embedding, topK, filters and minScore.
     * @returns Results sorted by normalized score (highest first).
     */
    async query(params: VectorQueryParams): Promise<VectorSearchResult[]> {
      const operation = 'query'
      const filter =
        params.filter && params.filter.length > 0 ? buildQdrantFilter(params.filter) : undefined
      // An empty `in` list can match nothing: answer without a round trip.
      if (filter === null) return []

      const distance = await distanceOf(operation, params.collection)
      const { data } = await send({
        operation,
        method: 'POST',
        path: `${collectionPath(params.collection)}/points/query`,
        body: {
          query: params.embedding,
          limit: params.topK ?? 10,
          with_payload: true,
          with_vector: true,
          ...(filter ? { filter } : {}),
        },
      })

      const results: VectorSearchResult[] = []
      for (const point of pointsOf(
        operation,
        field(field(data, 'result'), 'points'),
        'result.points',
      )) {
        const score = normalizeScore(point.score ?? 0, distance)
        if (params.minScore !== undefined && score < params.minScore) continue
        results.push({ record: toVectorRecord(point), score })
      }
      return results.sort((a, b) => b.score - a.score)
    },

    /**
     * Fetch records by id (missing ids are omitted).
     *
     * @param params - Fetch parameters including collection and IDs.
     * @returns The found records.
     */
    async fetch(params: VectorFetchParams): Promise<VectorRecord[]> {
      if (params.ids.length === 0) return []
      const operation = 'fetch'
      const { data } = await send({
        operation,
        method: 'POST',
        path: `${collectionPath(params.collection)}/points`,
        body: { ids: params.ids.map(toQdrantPointId), with_payload: true, with_vector: true },
      })
      return pointsOf(operation, field(data, 'result'), 'result').map(toVectorRecord)
    },

    /**
     * Delete records by id, waiting until the deletion is applied.
     *
     * @param params - Delete parameters including collection and IDs.
     */
    async delete(params: VectorDeleteParams): Promise<void> {
      if (params.ids.length === 0) return
      await send({
        operation: 'delete',
        method: 'POST',
        path: `${collectionPath(params.collection)}/points/delete?wait=true`,
        body: { points: params.ids.map(toQdrantPointId) },
      })
    },
  }
}

/**
 * The default Qdrant provider, configured from the environment (`QDRANT_URL`,
 * `QDRANT_API_KEY`) on each call. Safe to import anywhere on the server:
 * nothing is read or dialed until the first operation.
 */
export const provider: AIVectorStoreProvider = createProvider()
