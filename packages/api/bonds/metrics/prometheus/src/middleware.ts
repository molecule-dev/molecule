/**
 * HTTP request metrics middleware and the scrape endpoint handler.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import {
  type CounterMetric,
  type HistogramMetric,
  type MetricDefinition,
  type MetricsProvider,
  requireProvider,
} from '@molecule/api-metrics'

import type {
  HttpMetricsMiddleware,
  HttpMetricsMiddlewareOptions,
  HttpMetricsRequest,
  MetricsHandler,
  MetricsHandlerOptions,
} from './types.js'

/** Bonded logger (falls back to console) for recording failures. */
const logger = getLogger()

/** Name of the request counter recorded by the middleware. */
export const HTTP_REQUESTS_TOTAL = 'http_requests_total'

/** Name of the request duration histogram recorded by the middleware. */
export const HTTP_REQUEST_DURATION_SECONDS = 'http_request_duration_seconds'

/** Labels of both HTTP metrics. */
export const HTTP_METRIC_LABEL_NAMES: readonly string[] = Object.freeze([
  'method',
  'route',
  'status_code',
])

/** `route` label of requests no route matched (404s, responses sent by earlier middleware). */
export const UNMATCHED_ROUTE = 'unmatched'

/** Paths the middleware skips unless `excludePaths` is given. */
export const DEFAULT_EXCLUDED_PATHS: readonly string[] = Object.freeze(['/metrics', '/health'])

/** Methods recorded as-is; any other method is recorded as `OTHER` to keep the label bounded. */
const STANDARD_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH',
])

/**
 * Bounded `method` label value.
 *
 * @param method - The request method.
 * @returns The upper-cased standard method, or `'OTHER'`.
 */
const methodLabel = (method: unknown): string => {
  const upper = typeof method === 'string' ? method.toUpperCase() : ''
  return STANDARD_METHODS.has(upper) ? upper : 'OTHER'
}

/**
 * Bounded `status_code` label value.
 *
 * @param statusCode - The response status code.
 * @returns The code as text when it is an integer in 100–599, else `'unknown'`.
 */
const statusLabel = (statusCode: unknown): string => {
  return typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 100 &&
    statusCode <= 599
    ? String(statusCode)
    : 'unknown'
}

/**
 * Request path without the query string.
 *
 * @param req - The request.
 * @returns The path.
 */
const requestPath = (req: HttpMetricsRequest): string => {
  return req.path ?? (req.url ?? '').split('?', 1)[0]
}

/**
 * Default `route` label: the Express route template that matched
 * (`req.baseUrl + req.route.path`, e.g. `/api/users/:id`).
 *
 * @param req - The finished request.
 * @returns The route template, or `undefined` when no route matched.
 */
export const expressRouteTemplate = (req: HttpMetricsRequest): string | undefined => {
  const routePath = req.route?.path
  if (routePath === undefined || routePath === null || routePath === '') return undefined
  return `${req.baseUrl ?? ''}${String(routePath)}`
}

/**
 * Creates middleware that records every request as
 * `http_requests_total{method,route,status_code}` and
 * `http_request_duration_seconds{method,route,status_code}`.
 *
 * The `route` label is the matched ROUTE TEMPLATE (`/users/:id`), never the
 * raw URL, so series stay bounded; requests no route matched are recorded as
 * `'unmatched'`. Mount it before your routes. Without `options.provider` it
 * records into the provider bonded with `setProvider()`; a request arriving
 * before one is bonded fails with an error naming the fix.
 *
 * @example
 * ```typescript
 * import express from 'express'
 * import { setProvider } from '@molecule/api-metrics'
 * import {
 *   createHttpMetricsMiddleware,
 *   createMetricsHandler,
 *   provider,
 * } from '@molecule/api-metrics-prometheus'
 *
 * setProvider(provider)
 *
 * const app = express()
 * app.use(createHttpMetricsMiddleware())
 * app.get('/metrics', createMetricsHandler())
 * ```
 * @param options - Provider, excluded paths, route labeller and duration buckets.
 * @returns Express-compatible middleware.
 * @throws {Error} If `options.provider` is given and the metric definitions conflict with metrics it already holds.
 */
export const createHttpMetricsMiddleware = (
  options: HttpMetricsMiddlewareOptions = {},
): HttpMetricsMiddleware => {
  const excluded = new Set(options.excludePaths ?? DEFAULT_EXCLUDED_PATHS)
  const routeOf = options.route ?? expressRouteTemplate
  const requestsDefinition: MetricDefinition = {
    name: HTTP_REQUESTS_TOTAL,
    help: 'Total HTTP requests, by method, route template and status code.',
    labelNames: HTTP_METRIC_LABEL_NAMES,
  }
  const durationDefinition: MetricDefinition = {
    name: HTTP_REQUEST_DURATION_SECONDS,
    help: 'HTTP request duration in seconds, by method, route template and status code.',
    labelNames: HTTP_METRIC_LABEL_NAMES,
    ...(options.buckets === undefined ? {} : { buckets: options.buckets }),
  }

  let cache:
    { provider: MetricsProvider; requests: CounterMetric; duration: HistogramMetric } | undefined
  const metricsOf = (provider: MetricsProvider): NonNullable<typeof cache> => {
    if (!cache || cache.provider !== provider) {
      cache = {
        provider,
        requests: provider.counter(requestsDefinition),
        duration: provider.histogram(durationDefinition),
      }
    }
    return cache
  }
  if (options.provider) metricsOf(options.provider)

  return (req, res, next) => {
    if (excluded.has(requestPath(req))) {
      next()
      return
    }
    // Resolved before next() so a missing provider fails this request visibly.
    const { requests, duration } = metricsOf(options.provider ?? requireProvider())
    const startedAt = performance.now()
    res.on('finish', () => {
      // A throw inside a 'finish' listener would crash the process; log instead.
      try {
        const labels = {
          method: methodLabel(req.method),
          route: routeOf(req) || UNMATCHED_ROUTE,
          status_code: statusLabel(res.statusCode),
        }
        requests.inc(labels)
        duration.observe((performance.now() - startedAt) / 1000, labels)
      } catch (error) {
        logger.warn('@molecule/api-metrics-prometheus: failed to record HTTP request metrics', {
          error,
        })
      }
    })
    next()
  }
}

/**
 * Creates the scrape endpoint handler: responds `200` with the provider's
 * exposition text and matching `Content-Type`.
 *
 * Mount it where only your scraper can reach it (internal port, network
 * policy or an auth middleware in front): metrics reveal route names and
 * traffic volumes.
 *
 * @example
 * ```typescript
 * app.get('/metrics', requireInternalNetwork, createMetricsHandler())
 * ```
 * @param options - Optional provider (defaults to the bonded one, per request).
 * @returns Express / Node compatible request handler.
 */
export const createMetricsHandler = (options: MetricsHandlerOptions = {}): MetricsHandler => {
  return (_req, res) => {
    const metricsProvider = options.provider ?? requireProvider()
    const body = metricsProvider.render()
    res.statusCode = 200
    res.setHeader('Content-Type', metricsProvider.contentType)
    res.setHeader('Cache-Control', 'no-store')
    res.end(body)
  }
}
