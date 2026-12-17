/**
 * Types for the OpenFeature (OFREP) feature flags provider.
 *
 * @module
 */

/**
 * How the API key is sent to the flag backend. `'bearer'` sends
 * `Authorization: Bearer <key>` and `'api-key'` sends `X-API-Key: <key>`: the
 * two security schemes the OFREP specification defines.
 */
export type OpenFeatureAuthScheme = 'bearer' | 'api-key'

/**
 * Configuration for the OpenFeature (OFREP) feature flags provider. Every
 * field is optional: an omitted field is read from the environment on each
 * call, so a value resolved into `process.env` after import is honored.
 */
export interface OpenFeatureFlagConfig {
  /**
   * Root URL of the OFREP flag backend: the part BEFORE `/ofrep/v1`. Falls
   * back to `OPENFEATURE_BASE_URL`, then `OFREP_BASE_URL`. One of them is
   * required.
   */
  baseUrl?: string

  /**
   * Token or API key for the flag backend. Falls back to
   * `OPENFEATURE_API_KEY`, then `OFREP_API_KEY`. Leave unset for a backend
   * without auth.
   */
  apiKey?: string

  /**
   * How `apiKey` is sent. Falls back to `OPENFEATURE_AUTH_SCHEME`.
   *
   * @default 'bearer'
   */
  authScheme?: OpenFeatureAuthScheme

  /**
   * Extra headers sent with every request, for a backend that needs more than
   * a key (a namespace or environment header). A header named here replaces
   * the one this bond would set.
   */
  headers?: Record<string, string>

  /**
   * How long to wait for a response before the request is aborted, in
   * milliseconds.
   *
   * @default 10000
   */
  timeoutMs?: number

  /**
   * How many evaluation contexts keep their last bulk result and `ETag`, so
   * the next bulk evaluation of the same context can be answered with a
   * `304 Not Modified`. `0` turns this off.
   *
   * @default 1000
   */
  cacheSize?: number
}

/**
 * The evaluation context OFREP receives: an optional `targetingKey` naming
 * who the flag is evaluated for, plus any attributes the backend's targeting
 * rules read. Every value must be JSON-serializable.
 */
export interface OfrepContext {
  /** Stable identifier of the subject (the user id), used for sticky rollouts. */
  targetingKey?: string

  /** Any other attribute the backend's targeting rules read. */
  [attribute: string]: unknown
}

/**
 * One flag's evaluation as OFREP returns it. A failed evaluation carries
 * `errorCode` (and usually no `value`); a successful one carries `value`
 * unless the backend defers to the code default.
 */
export interface OfrepEvaluation {
  /** The flag key. */
  key: string

  /** The evaluated value: boolean, string, number or object. Absent when the backend defers to the code default. */
  value?: unknown

  /** Why the flag evaluated to this value (`STATIC`, `TARGETING_MATCH`, `SPLIT`, `DISABLED`, `UNKNOWN`). */
  reason?: string

  /** The name of the variant that was served. */
  variant?: string

  /** Arbitrary flag metadata the backend attached. */
  metadata?: Record<string, unknown>

  /** Set when this flag could not be evaluated (`FLAG_NOT_FOUND`, `TARGETING_KEY_MISSING`, `INVALID_CONTEXT`, `PARSE_ERROR`, `GENERAL`). */
  errorCode?: string

  /** Human-readable detail for `errorCode`. */
  errorDetails?: string
}

/**
 * The JSON body an OFREP backend sends with a non-2xx response.
 */
export interface OfrepErrorBody {
  /** The flag key the error is about, when the request named one. */
  key?: string

  /** OpenFeature error code (`INVALID_CONTEXT`, `TARGETING_KEY_MISSING`, `PARSE_ERROR`, `GENERAL`, `FLAG_NOT_FOUND`). */
  errorCode?: string

  /** Human-readable detail for the error. */
  errorDetails?: string
}

/**
 * Extra facts attached to an `OpenFeatureApiError` beyond the response body.
 */
export interface OpenFeatureApiErrorDetails {
  /** Error code to report when the response body carried none. */
  code?: string

  /** How long the bond holds back further requests, in milliseconds. */
  retryAfterMs?: number

  /** What to check or change, appended to the error message. */
  hint?: string
}

/**
 * The low-level OFREP client: the two evaluation endpoints with their raw
 * results. Use it for flags that are not boolean (a string, number or object
 * value, or the served variant name).
 */
export interface OpenFeatureClient {
  /**
   * Evaluates one flag (`POST /ofrep/v1/evaluate/flags/{key}`).
   *
   * @param key - The flag key.
   * @param context - Who the flag is evaluated for.
   * @returns The evaluation. A flag the backend does not know resolves with `errorCode: 'FLAG_NOT_FOUND'`.
   */
  evaluateFlag(key: string, context?: OfrepContext): Promise<OfrepEvaluation>

  /**
   * Evaluates every flag for one context (`POST /ofrep/v1/evaluate/flags`).
   *
   * @param context - Who the flags are evaluated for.
   * @returns One evaluation per flag. Do not mutate it: an unchanged result is served again from the bond's cache.
   */
  evaluateFlags(context?: OfrepContext): Promise<readonly OfrepEvaluation[]>
}
