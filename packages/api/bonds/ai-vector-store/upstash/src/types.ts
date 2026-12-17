/**
 * Upstash Vector-specific configuration and wire types.
 *
 * @module
 */

/**
 * Configuration for the Upstash Vector store provider.
 *
 * Every field is optional: anything left unset is read from the environment
 * on EACH request (never cached at construction), so secrets resolved into
 * `process.env` after startup are honored.
 */
export interface UpstashVectorConfig {
  /**
   * The index's REST URL (Upstash Console → Vector → your index → Connect).
   * Falls back to the `UPSTASH_VECTOR_REST_URL` env var. Upstash has no
   * shared API host — every index has its own endpoint, so this is required.
   */
  url?: string
  /** The index's read-write REST token. Falls back to the `UPSTASH_VECTOR_REST_TOKEN` env var. */
  token?: string
  /**
   * Prefix for the Upstash namespace each collection maps to. Defaults to
   * `'mol-'`, so collection `docs` lives in namespace `mol-docs` and
   * `listCollections()` ignores namespaces written by other tools. Set `''` to
   * use existing namespaces by their bare names.
   */
  namespacePrefix?: string
}

/** Similarity function an Upstash Vector index was created with (fixed per index). */
export type UpstashSimilarityFunction = 'COSINE' | 'EUCLIDEAN' | 'DOT_PRODUCT'

/**
 * The subset of `GET /info` this bond reads.
 */
export interface UpstashVectorIndexInfo {
  /** Dimension of the index's dense vectors (fixed when the index was created). */
  dimension: number
  /** Similarity function name as reported by Upstash (e.g. `'COSINE'`). */
  similarityFunction: string
  /** Index type (`'DENSE'`, `'SPARSE'` or `'HYBRID'`), when reported. */
  indexType?: string
}

/**
 * The JSON body of an Upstash Vector error response (`{ "error": "...", "status": 401 }`).
 */
export interface UpstashVectorErrorBody {
  /** Human-readable error message from Upstash. */
  error?: string
  /** HTTP status echoed in the body, when present. */
  status?: number
  /** Machine-readable error code, when the body carries one (Upstash currently sends none). */
  code?: string
}
