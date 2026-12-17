/**
 * Weaviate-specific configuration and error types.
 *
 * @module
 */

import type { DistanceMetric } from '@molecule/api-ai-vector-store'

/**
 * Configuration for the Weaviate vector store provider. Every field is
 * optional: an omitted `url` / `apiKey` is read from the environment on EACH
 * request (`WEAVIATE_URL`, then `WEAVIATE_BASE_URL`, then
 * `http://localhost:8080`; and `WEAVIATE_API_KEY`), so secrets resolved after
 * import are honored.
 */
export interface WeaviateConfig {
  /**
   * Weaviate base URL WITH its scheme, e.g. `https://abc123.c0.europe-west3.gcp.weaviate.cloud`
   * or `http://localhost:8080`. A trailing `/v1` is dropped (the bond adds it).
   * Falls back to `WEAVIATE_URL`, then `WEAVIATE_BASE_URL`, then `http://localhost:8080`.
   */
  url?: string
  /**
   * Weaviate API key, sent as `Authorization: Bearer <key>`. Falls back to
   * `WEAVIATE_API_KEY`. Required for Weaviate Cloud (`*.weaviate.cloud`,
   * `*.weaviate.network`) — a cloud URL without one throws `config.notConfigured`.
   */
  apiKey?: string
  /**
   * Prefix of every Weaviate class this provider creates, so molecule collections
   * never collide with other classes on a shared cluster. Must start with an
   * uppercase ASCII letter and contain only ASCII letters, digits and `_`.
   * `listCollections()` only returns classes carrying it. Defaults to `'Mol_'`.
   */
  classPrefix?: string
  /** Distance metric for new collections when `createCollection` omits one. Defaults to `'cosine'`. */
  defaultMetric?: DistanceMetric
  /** Per-request timeout in milliseconds. Defaults to `30000`. */
  timeoutMs?: number
}

/**
 * A Weaviate error body, narrowed to its messages. REST errors arrive as
 * `{ error: [{ message }] }`, GraphQL errors as `{ errors: [{ message }] }` and
 * batch failures as per-object `result.errors.error[].message`; all three are
 * collected here.
 */
export interface WeaviateErrorBody {
  /** Weaviate's error messages, in the order they were reported. */
  messages: string[]
}
