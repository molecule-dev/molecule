/**
 * Type definitions for the Algolia search provider.
 *
 * @module
 */

import type { SortField } from '@molecule/api-search'

export type {
  BulkIndexResult,
  FacetCount,
  FieldType,
  IndexDocument,
  IndexSchema,
  SearchHit,
  SearchProvider,
  SearchQuery,
  SearchResult,
  SortDirection,
  SortField,
  Suggestion,
  SuggestOptions,
} from '@molecule/api-search'

/**
 * Configuration options for the Algolia search provider. Every option is
 * optional: credentials and the base URL fall back to environment variables,
 * which are read on each call (never at import time).
 */
export interface AlgoliaOptions {
  /**
   * Algolia application ID.
   *
   * @default process.env.ALGOLIA_APP_ID
   */
  appId?: string

  /**
   * Algolia API key (the Admin API key, or a key with the `search`,
   * `addObject`, `deleteObject`, `deleteIndex`, `settings` and `editSettings`
   * ACLs).
   *
   * @default process.env.ALGOLIA_API_KEY
   */
  apiKey?: string

  /**
   * Origin that receives every request, instead of Algolia's read and write
   * hosts for the application. For a proxy or a test server.
   *
   * @default process.env.ALGOLIA_BASE_URL
   */
  baseUrl?: string

  /**
   * Whether a write (`index`, `bulkIndex`, `delete`, `createIndex`,
   * `deleteIndex`) resolves only after Algolia has published its task, so the
   * next search already sees the change. Set `false` to resolve as soon as
   * Algolia has queued the write.
   *
   * @default true
   */
  waitForTasks?: boolean

  /**
   * How long (in milliseconds) to wait for Algolia to publish a write task
   * before throwing. A timeout means "still processing", not "failed". Set `0`
   * to wait forever.
   *
   * @default 30000
   */
  taskTimeoutMs?: number

  /**
   * How long (in milliseconds) a single HTTP request may take before it is
   * aborted.
   *
   * @default 30000
   */
  requestTimeoutMs?: number

  /**
   * Names the replica index that serves a sorted search. Algolia sorts
   * through replica indices, one per sort order, so `createIndex()` creates
   * the replica this returns for each sortable field and direction, and
   * `search()` queries the one it returns for the query's `sort`.
   *
   * @default `${indexName}_${field}_${direction}`, repeated for each sort field
   */
  sortReplica?: (indexName: string, sort: SortField[]) => string
}

/**
 * One HTTP request to Algolia's Search REST API.
 */
export interface AlgoliaRequest {
  /**
   * The `SearchProvider` operation the request belongs to (`'search'`,
   * `'index'`, …), recorded with failure telemetry.
   */
  operation: string

  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'

  /**
   * Which Algolia host answers: `read` is the search network
   * (`<application ID>-dsn.algolia.net`), `write` the main cluster
   * (`<application ID>.algolia.net`).
   */
  target: 'read' | 'write'

  /** URL path starting with `/1/`, with every segment already URL-encoded. */
  path: string

  /** JSON request body. */
  body?: unknown

  /**
   * Resolve `undefined` on a 404 instead of throwing, for lookups where
   * "not there" is an answer (a missing document, an index not created yet).
   */
  allowNotFound?: boolean
}

/**
 * The body of an Algolia error response.
 */
export interface AlgoliaErrorBody {
  /** Algolia's description of the error. */
  message?: string

  /** The HTTP status, as Algolia repeats it in the body. */
  status?: number

  /** A machine-readable error code. Algolia's Search API rarely sends one. */
  code?: string
}
