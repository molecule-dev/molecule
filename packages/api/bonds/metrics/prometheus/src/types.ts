/**
 * Type definitions for the Prometheus metrics provider.
 *
 * @module
 */

import type { MetricLabels, MetricsProvider } from '@molecule/api-metrics'

/**
 * Exposition format produced by `render()`.
 * - `'prometheus'` — Prometheus text format 0.0.4 (default; every scraper reads it).
 * - `'openmetrics'` — OpenMetrics 1.0 text (counter families without `_total`,
 *   samples with it; `# EOF` terminator).
 */
export type ExpositionFormat = 'prometheus' | 'openmetrics'

/**
 * Options for {@link createProvider}.
 */
export interface PrometheusProviderConfig {
  /**
   * Prepended to every metric name (e.g. `'myapp_'`). Must itself be a valid
   * metric-name start: letters, digits, `_` and `:`, not starting with a digit.
   */
  prefix?: string
  /**
   * Labels added to every series of every metric (e.g. `{ service: 'api' }`).
   * Names follow the label-name rules and may not be `le`; a metric may not
   * declare a label that is also a default label.
   */
  defaultLabels?: MetricLabels
  /**
   * Exposition format of `render()` and the matching `contentType`.
   * @defaultValue 'prometheus'
   */
  format?: ExpositionFormat
  /**
   * Cap on distinct label sets per metric; new label sets past it are dropped
   * with one warning per metric. Pass `Infinity` to disable.
   * @defaultValue 10000
   */
  maxSeriesPerMetric?: number
}

/**
 * The provider returned by {@link createProvider}.
 */
export interface PrometheusMetricsProvider extends MetricsProvider {
  /** Exposition format `render()` produces. */
  readonly format: ExpositionFormat
}

/**
 * Request fields the HTTP metrics middleware reads (Express-compatible).
 */
export interface HttpMetricsRequest {
  /** HTTP method. */
  method?: string
  /** Path without the query string (Express `req.path`). */
  path?: string
  /** Request URL, used when `path` is absent. */
  url?: string
  /** Mount path of the router that matched (Express `req.baseUrl`). */
  baseUrl?: string
  /** The matched route (Express sets `req.route.path` to the route template). */
  route?: { path?: unknown }
}

/**
 * Response fields the HTTP metrics middleware reads (Express / Node compatible).
 */
export interface HttpMetricsResponse {
  /** Final HTTP status code, read once the response finishes. */
  statusCode?: number
  /** Registers the `'finish'` listener that records the request. */
  on(event: 'finish', listener: () => void): unknown
}

/** Express-compatible `next` callback. */
export type HttpMetricsNext = (err?: unknown) => void

/** Express-compatible middleware returned by `createHttpMetricsMiddleware()`. */
export type HttpMetricsMiddleware = (
  req: HttpMetricsRequest,
  res: HttpMetricsResponse,
  next: HttpMetricsNext,
) => void

/**
 * Options for `createHttpMetricsMiddleware()`.
 */
export interface HttpMetricsMiddlewareOptions {
  /**
   * Provider to record into. Defaults to the provider bonded with
   * `setProvider()` from `@molecule/api-metrics`, looked up per request.
   */
  provider?: MetricsProvider
  /**
   * Request paths (exact match, without query string) that are not recorded.
   * @defaultValue ['/metrics', '/health']
   */
  excludePaths?: readonly string[]
  /**
   * Returns the `route` label for a finished request. It MUST return a bounded
   * value such as a route template — never `req.url` or `req.path`, which embed
   * IDs and grow one series per distinct URL. Returning `undefined` or `''`
   * records `'unmatched'`. Defaults to the Express route template
   * (`req.baseUrl + req.route.path`).
   */
  route?: (req: HttpMetricsRequest) => string | undefined
  /**
   * Bucket upper bounds (seconds) for `http_request_duration_seconds`.
   * Defaults to the provider's default buckets.
   */
  buckets?: readonly number[]
}

/**
 * Response fields the scrape handler writes (Express / Node compatible).
 */
export interface MetricsHandlerResponse {
  /** Response status code. */
  statusCode?: number
  /** Sets a response header. */
  setHeader(name: string, value: string): unknown
  /** Sends the body and ends the response. */
  end(body: string): unknown
}

/** Scrape endpoint handler returned by `createMetricsHandler()`. */
export type MetricsHandler = (req: unknown, res: MetricsHandlerResponse) => void

/**
 * Options for `createMetricsHandler()`.
 */
export interface MetricsHandlerOptions {
  /**
   * Provider to render. Defaults to the provider bonded with `setProvider()`
   * from `@molecule/api-metrics`, looked up per request.
   */
  provider?: MetricsProvider
}
