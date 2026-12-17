/**
 * Qdrant-specific configuration and error types.
 *
 * @module
 */

import type { DistanceMetric } from '@molecule/api-ai-vector-store'

/**
 * Configuration for the Qdrant vector store provider. Every field is optional:
 * an omitted `url` / `apiKey` is read from the environment on EACH request
 * (`QDRANT_URL`, then `QDRANT_BASE_URL`, then `http://localhost:6333`; and
 * `QDRANT_API_KEY`), so secrets resolved after import are honored.
 */
export interface QdrantConfig {
  /**
   * Qdrant REST endpoint, e.g. `https://xyz.eu-central.aws.cloud.qdrant.io:6333`.
   * Falls back to `QDRANT_URL`, then `QDRANT_BASE_URL`, then `http://localhost:6333`.
   */
  url?: string
  /** Qdrant API key, sent as the `api-key` header. Falls back to `QDRANT_API_KEY`. */
  apiKey?: string
  /**
   * Prefix added to every collection name on the Qdrant side, so several apps can
   * share one cluster. `listCollections()` only returns prefixed collections, with
   * the prefix stripped. Defaults to `''` (collections keep their exact names).
   */
  collectionPrefix?: string
  /** Distance metric for new collections when `createCollection` omits one. Defaults to `'cosine'`. */
  defaultMetric?: DistanceMetric
  /** Per-request timeout in milliseconds. Defaults to `30000`. */
  timeoutMs?: number
}

/**
 * The error body Qdrant returns on a failed request (`{ status: { error }, time }`),
 * narrowed to its two fields.
 */
export interface QdrantErrorBody {
  /** Qdrant's free-text error message, e.g. "Not found: Collection `docs` doesn't exist!". */
  error: string | undefined
  /** Server-side processing time in seconds, when reported. */
  time: number | undefined
}
