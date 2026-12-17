/**
 * Upstash Vector implementation of AIVectorStoreProvider.
 *
 * Maps the molecule collection abstraction to namespaces of ONE Upstash
 * Vector index (prefixed with a configurable string to avoid clashing with
 * namespaces written by other tools). The index's dimension and similarity
 * function are fixed when it is created in the Upstash console, so every
 * collection shares them.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions even when
// provider.js is imported directly (not through the package barrel).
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

import { UPSTASH_VECTOR_URL_ENV, upstashRequest } from './client.js'
import {
  filterMatchesNothing,
  fromUpstashSimilarity,
  namespacedPath,
  parseAcknowledgement,
  parseFetchedRecords,
  parseIndexInfo,
  parseNamespaces,
  parseQueryMatches,
  toNamespace,
  toUpstashFilter,
  toUpstashSimilarity,
} from './mapping.js'
import type { UpstashVectorConfig } from './types.js'

/** Default prefix for the Upstash namespace each collection maps to. */
export const UPSTASH_VECTOR_DEFAULT_NAMESPACE_PREFIX = 'mol-'

/**
 * Vectors per upsert request. Upstash recommends batches of at most 1000;
 * 100 keeps a request with 1536–3072-dimension vectors to a few MB of JSON.
 */
const UPSERT_BATCH_SIZE = 100

/** Results returned by `query` when `topK` is omitted (the core's documented default). */
const DEFAULT_TOP_K = 10

/** Flags that make `query` / `fetch` return everything a VectorRecord carries. */
const INCLUDE_ALL = { includeMetadata: true, includeVectors: true, includeData: true } as const

/**
 * Upstash Vector store provider.
 *
 * Implements the `AIVectorStoreProvider` interface over the Upstash Vector
 * REST API with global `fetch`. Configuration is resolved on every request,
 * so constructing the provider never throws and never reads secrets.
 */
class UpstashVectorProvider implements AIVectorStoreProvider {
  readonly name = 'upstash'
  private readonly config: UpstashVectorConfig
  private readonly namespacePrefix: string
  /**
   * Collections created in this process. Upstash creates a namespace on its
   * first upsert, so a created-but-empty collection is invisible to
   * `list-namespaces`; tracking it keeps `listCollections()` consistent with
   * `createCollection()` within the process.
   */
  private readonly createdCollections = new Set<string>()

  /**
   * Creates a new Upstash Vector provider.
   *
   * @param config - Provider configuration. URL and token default to the
   *   `UPSTASH_VECTOR_REST_URL` / `UPSTASH_VECTOR_REST_TOKEN` env vars, read per request.
   */
  constructor(config: UpstashVectorConfig = {}) {
    this.config = { ...config }
    this.namespacePrefix = config.namespacePrefix ?? UPSTASH_VECTOR_DEFAULT_NAMESPACE_PREFIX
  }

  /**
   * Returns the validated Upstash namespace for a collection.
   *
   * @param collection - Collection name.
   * @returns The namespace name.
   */
  private namespace(collection: string): string {
    return toNamespace(this.namespacePrefix, collection)
  }

  /**
   * Lists every namespace in the index.
   *
   * @param operation - Telemetry operation name of the calling method.
   * @returns Namespace names (the default namespace is `''`).
   */
  private listNamespaces(operation: string): Promise<string[]> {
    return upstashRequest(this.config, {
      operation,
      method: 'GET',
      path: 'list-namespaces',
      parse: parseNamespaces,
    })
  }

  /**
   * Validates a collection against the index and records it. Upstash has no
   * create-namespace call (namespaces appear on first upsert), so this checks
   * that the index's fixed dimension — and the metric, when one is passed —
   * match. Idempotent: repeating the same call is a no-op.
   *
   * @param params - Collection creation parameters.
   * @throws {Error} when the index's dimension (or an explicitly requested metric) differs, or the index is sparse-only.
   */
  async createCollection(params: CreateCollectionParams): Promise<void> {
    this.namespace(params.name)
    if (!Number.isInteger(params.dimension) || params.dimension <= 0) {
      throw new TypeError(
        `Collection "${params.name}" dimension must be a positive integer, got ${String(params.dimension)}.`,
      )
    }

    const info = await upstashRequest(this.config, {
      operation: 'createCollection',
      method: 'GET',
      path: 'info',
      parse: parseIndexInfo,
    })

    if (info.indexType?.toUpperCase() === 'SPARSE') {
      throw new Error(
        `Cannot create collection "${params.name}": the Upstash Vector index at ${UPSTASH_VECTOR_URL_ENV} is ` +
          'SPARSE-only and cannot store dense embeddings. Create a DENSE (or HYBRID) index in the Upstash console.',
      )
    }
    if (info.dimension !== params.dimension) {
      throw new Error(
        `Cannot create collection "${params.name}" with dimension ${params.dimension}: the Upstash Vector ` +
          `index has dimension ${info.dimension}, fixed when the index was created, and every collection in it ` +
          `shares that dimension. Embed with a model that outputs ${info.dimension} dimensions, or point ` +
          `${UPSTASH_VECTOR_URL_ENV} at an index created with dimension ${params.dimension}.`,
      )
    }
    if (params.metric !== undefined) {
      const indexMetric = fromUpstashSimilarity(info.similarityFunction)
      if (indexMetric !== undefined && indexMetric !== params.metric) {
        throw new Error(
          `Cannot create collection "${params.name}" with metric "${params.metric}": the Upstash Vector index ` +
            `uses ${info.similarityFunction}, fixed when the index was created. Omit \`metric\` to use the ` +
            `index's, or point ${UPSTASH_VECTOR_URL_ENV} at an index created with ` +
            `${toUpstashSimilarity(params.metric)}.`,
        )
      }
    }

    this.createdCollections.add(params.name)
  }

  /**
   * Delete a collection by deleting its Upstash namespace and every vector in
   * it. Deleting a collection that was never written is a no-op.
   *
   * @param name - Name of the collection to delete.
   */
  async deleteCollection(name: string): Promise<void> {
    const namespace = this.namespace(name)
    const existing = await this.listNamespaces('deleteCollection')
    if (existing.includes(namespace)) {
      await upstashRequest(this.config, {
        operation: 'deleteCollection',
        method: 'DELETE',
        path: namespacedPath('delete-namespace', namespace),
        parse: parseAcknowledgement,
      })
    }
    this.createdCollections.delete(name)
  }

  /**
   * List collections: namespaces carrying the configured prefix (never the
   * default `''` namespace), plus collections created in this process that
   * have no vectors yet.
   *
   * @returns Sorted collection names.
   */
  async listCollections(): Promise<string[]> {
    const namespaces = await this.listNamespaces('listCollections')
    const names = new Set(this.createdCollections)
    for (const namespace of namespaces) {
      if (namespace === '' || !namespace.startsWith(this.namespacePrefix)) continue
      const name = namespace.slice(this.namespacePrefix.length)
      if (name) names.add(name)
    }
    return [...names].sort()
  }

  /**
   * Upsert vector records into a collection in batches of 100. `content` is
   * stored in Upstash's `data` field; `metadata` is stored as-is.
   *
   * @param params - Upsert parameters including collection and records.
   */
  async upsert(params: VectorUpsertParams): Promise<void> {
    const path = namespacedPath('upsert', this.namespace(params.collection))
    if (params.records.length === 0) return

    const vectors = params.records.map((record) => ({
      id: record.id,
      vector: record.embedding,
      ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
      ...(record.content !== undefined ? { data: record.content } : {}),
    }))

    for (let i = 0; i < vectors.length; i += UPSERT_BATCH_SIZE) {
      await upstashRequest(this.config, {
        operation: 'upsert',
        method: 'POST',
        path,
        body: vectors.slice(i, i + UPSERT_BATCH_SIZE),
        parse: parseAcknowledgement,
      })
    }
  }

  /**
   * Query for similar vectors. Upstash normalizes dense-index scores to 0–1
   * (higher is more similar) for every similarity function, so scores pass
   * through unchanged and `minScore` applies to them directly (a HYBRID
   * index's scores are unbounded — use a DENSE index).
   *
   * @param params - Query parameters including embedding, topK, and optional filters.
   * @returns Results sorted by similarity (highest first).
   */
  async query(params: VectorQueryParams): Promise<VectorSearchResult[]> {
    const path = namespacedPath('query', this.namespace(params.collection))
    const filter = toUpstashFilter(params.filter)
    if (filterMatchesNothing(params.filter)) return []

    const matches = await upstashRequest(this.config, {
      operation: 'query',
      method: 'POST',
      path,
      body: {
        vector: params.embedding,
        topK: params.topK ?? DEFAULT_TOP_K,
        ...INCLUDE_ALL,
        ...(filter !== undefined ? { filter } : {}),
      },
      parse: parseQueryMatches,
    })

    const { minScore } = params
    return minScore === undefined ? matches : matches.filter((match) => match.score >= minScore)
  }

  /**
   * Fetch vector records by their IDs.
   *
   * @param params - Fetch parameters including collection and IDs.
   * @returns Found vector records in request order (missing IDs are omitted).
   */
  async fetch(params: VectorFetchParams): Promise<VectorRecord[]> {
    const path = namespacedPath('fetch', this.namespace(params.collection))
    if (params.ids.length === 0) return []

    return upstashRequest(this.config, {
      operation: 'fetch',
      method: 'POST',
      path,
      body: { ids: params.ids, ...INCLUDE_ALL },
      parse: parseFetchedRecords,
    })
  }

  /**
   * Delete vector records by their IDs. Unknown IDs are ignored.
   *
   * @param params - Delete parameters including collection and IDs.
   */
  async delete(params: VectorDeleteParams): Promise<void> {
    const path = namespacedPath('delete', this.namespace(params.collection))
    if (params.ids.length === 0) return

    await upstashRequest(this.config, {
      operation: 'delete',
      method: 'POST',
      path,
      body: { ids: params.ids },
      parse: parseAcknowledgement,
    })
  }
}

/**
 * Creates an Upstash Vector store provider instance. Never throws: the URL
 * and token are resolved (and validated) on each request.
 *
 * @param config - Upstash Vector configuration.
 * @returns An `AIVectorStoreProvider` backed by Upstash Vector.
 */
export function createProvider(config?: UpstashVectorConfig): AIVectorStoreProvider {
  return new UpstashVectorProvider(config)
}

/**
 * The provider implementation, configured from `UPSTASH_VECTOR_REST_URL` /
 * `UPSTASH_VECTOR_REST_TOKEN`. Safe to import before secrets resolve — the
 * environment is read on each request, not at import time.
 */
export const provider: AIVectorStoreProvider = createProvider()
