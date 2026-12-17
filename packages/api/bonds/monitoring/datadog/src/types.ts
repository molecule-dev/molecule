/**
 * Type definitions for the Datadog monitoring provider.
 * @module
 */

import type { MonitoringProvider } from '@molecule/api-monitoring'

/**
 * Configuration options for the Datadog monitoring provider.
 *
 * Every option is optional. Numeric options are checked by `createProvider()`,
 * which throws a `RangeError` naming the option for `NaN`, `Infinity`, a
 * fraction, zero or a negative value.
 */
export interface DatadogMonitoringOptions {
  /**
   * Timeout in milliseconds for each individual check before it is
   * considered 'down'. Defaults to 10000.
   */
  checkTimeoutMs?: number
  /**
   * How long buffered telemetry waits before a background flush, in
   * milliseconds. Defaults to 10000.
   */
  flushIntervalMs?: number
  /**
   * Most metric series sent in one `POST /api/v2/series` request. A
   * background flush starts at once when this many are buffered.
   * Defaults to 200.
   */
  maxBatchSize?: number
  /**
   * Most metric series kept in the buffer while Datadog is unreachable or
   * `DD_API_KEY` is unset; the oldest are dropped first. Also caps buffered
   * events. Must be at least `maxBatchSize`. Defaults to 2000.
   */
  maxBufferSize?: number
  /**
   * Timeout in milliseconds for each request to Datadog. Defaults to 10000.
   */
  requestTimeoutMs?: number
  /**
   * Metric name prefix. Must start with a letter and contain only letters,
   * digits, `_` and `.`. Defaults to `'molecule.health'`.
   */
  metricPrefix?: string
  /**
   * `service` tag. Defaults to `DD_SERVICE`, read on each `runAll()`.
   */
  service?: string
  /**
   * `env` tag. Defaults to `DD_ENV`, read on each `runAll()`.
   */
  env?: string
  /**
   * `version` tag. Defaults to `DD_VERSION`, read on each `runAll()`.
   */
  version?: string
  /**
   * Extra `key:value` tags added to every metric and event.
   */
  tags?: string[]
  /**
   * Post a Datadog event when a check changes status. Defaults to `true`.
   */
  events?: boolean
}

/**
 * A MonitoringProvider that also exports health check results to Datadog.
 */
export interface DatadogMonitoringProvider extends MonitoringProvider {
  /**
   * Sends every buffered metric series and event to Datadog now.
   *
   * Resolves at once when nothing is buffered. Rejects with a tagged
   * config-missing error when `DD_API_KEY` is unset, or with
   * `DatadogApiError` / the network error when Datadog refuses or cannot be
   * reached. Data that may succeed on a retry (a network error, a timeout,
   * a 408, 429 or 5xx answer, a missing key) stays buffered.
   *
   * @returns Resolves once the buffer was sent.
   */
  flush(): Promise<void>

  /**
   * Stops the background flush timer and sends what is still buffered.
   * Never rejects: a failed final flush is logged. After shutdown health
   * checks keep working but record no more telemetry. Safe to call twice.
   *
   * @returns Resolves once the final flush finished or failed.
   */
  shutdown(): Promise<void>
}

/**
 * Datadog v2 metric intake type: 0 unspecified, 1 count, 2 rate, 3 gauge.
 */
export type DatadogMetricType = 0 | 1 | 2 | 3

/**
 * One point of a Datadog metric series.
 */
export interface DatadogMetricPoint {
  /** POSIX time in whole seconds. */
  timestamp: number
  /** The point value. */
  value: number
}

/**
 * One series in a `POST /api/v2/series` body.
 */
export interface DatadogMetricSeries {
  /** Metric name (e.g. `molecule.health.check.latency`). */
  metric: string
  /** Intake type (3 = gauge). */
  type: DatadogMetricType
  /** The points of this series. */
  points: DatadogMetricPoint[]
  /** `key:value` tags. */
  tags?: string[]
  /** Unit of the point values (e.g. `millisecond`). */
  unit?: string
}

/**
 * Body of `POST /api/v2/series`.
 */
export interface DatadogSeriesPayload {
  /** The series to submit. */
  series: DatadogMetricSeries[]
}

/**
 * Datadog event alert type.
 */
export type DatadogEventAlertType = 'error' | 'warning' | 'info' | 'success'

/**
 * Body of `POST /api/v1/events`.
 */
export interface DatadogEvent {
  /** Event title, at most 100 characters. */
  title: string
  /** Event text, at most 4000 characters. */
  text: string
  /** Severity shown in the Datadog event stream. */
  alert_type: DatadogEventAlertType
  /** POSIX time in whole seconds. */
  date_happened: number
  /** `key:value` tags. */
  tags?: string[]
  /** Groups related events in the event stream, at most 100 characters. */
  aggregation_key?: string
  /** Event priority. */
  priority?: 'normal' | 'low'
}

/**
 * Datadog's error body: `{ "errors": ["..."] }`.
 */
export interface DatadogErrorBody {
  /** Error messages from Datadog. */
  errors: string[]
}

/**
 * A 2xx answer from a Datadog intake endpoint.
 */
export interface DatadogSubmitResult {
  /** HTTP status (202 when Datadog accepted the payload). */
  status: number
  /**
   * Errors Datadog listed in an accepted response (some series or points
   * were refused while the rest were stored). Empty when everything was
   * accepted.
   */
  errors: string[]
}

/**
 * Per-request options for the Datadog HTTP client.
 */
export interface DatadogRequestOptions {
  /** Request timeout in milliseconds. Defaults to 10000. */
  timeoutMs?: number
}
