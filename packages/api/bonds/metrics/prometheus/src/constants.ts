/**
 * Constants of the Prometheus metrics provider.
 *
 * @module
 */

/** `Content-Type` of the Prometheus text exposition format 0.0.4. */
export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

/** `Content-Type` of the OpenMetrics 1.0 text format. */
export const OPENMETRICS_CONTENT_TYPE = 'application/openmetrics-text; version=1.0.0; charset=utf-8'

/** Default histogram bucket upper bounds, in seconds. */
export const DEFAULT_BUCKETS: readonly number[] = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
])

/**
 * Default cap on distinct label sets per metric. Past it, new label sets are
 * dropped (with one warning per metric) instead of growing memory without
 * bound when a label carries unbounded values.
 */
export const DEFAULT_MAX_SERIES_PER_METRIC = 10_000

/** Valid Prometheus metric name. */
export const METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/

/** Valid Prometheus label name (names starting with `__` are additionally reserved). */
export const LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/
