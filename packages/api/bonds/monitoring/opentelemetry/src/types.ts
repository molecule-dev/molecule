/**
 * Type definitions for the OpenTelemetry (OTLP/HTTP) monitoring provider:
 * its options, the provider it returns, and the OTLP JSON wire shapes it sends.
 *
 * @module
 */

import type { MonitoringProvider } from '@molecule/api-monitoring'

/** A value an OTLP attribute can carry from this bond: a string, number or boolean. */
export type OtlpAttributeValue = string | number | boolean

/**
 * Attributes as a plain object. A key whose value is `undefined` is left out
 * of the payload, so optional attributes can be written inline.
 */
export type OtlpAttributes = Record<string, OtlpAttributeValue | undefined>

/** One `key=value` entry parsed from an `OTEL_*` list, with where it was written. */
export interface OtlpKeyValueEntry {
  /** The percent-decoded key. */
  key: string
  /** The percent-decoded value. */
  value: string
  /** The entry's 1-based position in the comma-separated list, blank entries included. */
  position: number
}

/** How OTLP JSON writes a double that JSON has no number for. */
export type OtlpNonFiniteDouble = 'NaN' | 'Infinity' | '-Infinity'

/**
 * An OTLP `AnyValue`: exactly one field is set. `intValue` is a decimal
 * string because OTLP JSON encodes 64-bit integers as strings.
 */
export interface OtlpAnyValue {
  /** A string value. */
  stringValue?: string
  /** A boolean value. */
  boolValue?: boolean
  /** An integer value, as a decimal string. */
  intValue?: string
  /** A floating-point value. */
  doubleValue?: number | OtlpNonFiniteDouble
}

/** An OTLP `KeyValue`: one attribute. */
export interface OtlpKeyValue {
  /** The attribute name. */
  key: string
  /** The attribute value. */
  value: OtlpAnyValue
}

/** An OTLP `Resource`: the attributes that identify the service sending telemetry. */
export interface OtlpResource {
  /** The resource attributes; `service.name` is always first. */
  attributes: OtlpKeyValue[]
}

/** An OTLP `InstrumentationScope`: the library that produced the telemetry. */
export interface OtlpInstrumentationScope {
  /** The library name. */
  name: string
}

/** An OTLP `NumberDataPoint`: one gauge reading. Exactly one of `asInt` / `asDouble` is set. */
export interface OtlpNumberDataPoint {
  /** The reading's attributes, left out when there are none. */
  attributes?: OtlpKeyValue[]
  /** When the reading was taken, in nanoseconds since the Unix epoch, as a decimal string. */
  timeUnixNano: string
  /** An integer reading, as a decimal string. */
  asInt?: string
  /** A floating-point reading. */
  asDouble?: number | OtlpNonFiniteDouble
}

/** An OTLP `Gauge`: the readings of one metric. */
export interface OtlpGauge {
  /** The readings. */
  dataPoints: OtlpNumberDataPoint[]
}

/** An OTLP `Metric`. This bond only sends gauges. */
export interface OtlpMetric {
  /** The metric name. */
  name: string
  /** What the metric measures. */
  description?: string
  /** The unit of the readings (UCUM, e.g. `ms`). */
  unit?: string
  /** The gauge readings. */
  gauge: OtlpGauge
}

/** An OTLP `ScopeMetrics`: the metrics one library produced. */
export interface OtlpScopeMetrics {
  /** The producing library. */
  scope: OtlpInstrumentationScope
  /** Its metrics. */
  metrics: OtlpMetric[]
}

/** An OTLP `ResourceMetrics`: the metrics of one resource. */
export interface OtlpResourceMetrics {
  /** The resource. */
  resource: OtlpResource
  /** Its metrics, by scope. */
  scopeMetrics: OtlpScopeMetrics[]
}

/** The JSON body of `POST /v1/metrics` (`ExportMetricsServiceRequest`). */
export interface OtlpExportMetricsServiceRequest {
  /** The exported metrics, by resource. */
  resourceMetrics: OtlpResourceMetrics[]
}

/**
 * An OTLP span kind, as the integer OTLP JSON requires: `0` unspecified,
 * `1` internal, `2` server, `3` client, `4` producer, `5` consumer.
 */
export type OtlpSpanKind = 0 | 1 | 2 | 3 | 4 | 5

/** An OTLP status code, as the integer OTLP JSON requires: `0` unset, `1` ok, `2` error. */
export type OtlpStatusCode = 0 | 1 | 2

/** An OTLP span `Status`. */
export interface OtlpSpanStatus {
  /** The status code. */
  code: OtlpStatusCode
  /** A description of the error; only meaningful with the error code. */
  message?: string
}

/** An OTLP `Span` as OTLP JSON writes it. */
export interface OtlpSpan {
  /** The trace ID: 32 lowercase hex characters. */
  traceId: string
  /** The span ID: 16 lowercase hex characters. */
  spanId: string
  /** The parent span's ID, left out on a root span. */
  parentSpanId?: string
  /** The span name. */
  name: string
  /** The span kind. */
  kind: OtlpSpanKind
  /** When the span started, in nanoseconds since the Unix epoch, as a decimal string. */
  startTimeUnixNano: string
  /** When the span ended, in nanoseconds since the Unix epoch, as a decimal string. */
  endTimeUnixNano: string
  /** The span's attributes, left out when there are none. */
  attributes?: OtlpKeyValue[]
  /** The span's status, left out when unset. */
  status?: OtlpSpanStatus
}

/** An OTLP `ScopeSpans`: the spans one library produced. */
export interface OtlpScopeSpans {
  /** The producing library. */
  scope: OtlpInstrumentationScope
  /** Its spans. */
  spans: OtlpSpan[]
}

/** An OTLP `ResourceSpans`: the spans of one resource. */
export interface OtlpResourceSpans {
  /** The resource. */
  resource: OtlpResource
  /** Its spans, by scope. */
  scopeSpans: OtlpScopeSpans[]
}

/** The JSON body of `POST /v1/traces` (`ExportTraceServiceRequest`). */
export interface OtlpExportTraceServiceRequest {
  /** The exported spans, by resource. */
  resourceSpans: OtlpResourceSpans[]
}

/**
 * One gauge reading waiting to be exported. Readings that share a `name` are
 * sent as one metric; the first reading's `description` and `unit` are used.
 */
export interface OtlpGaugeSample {
  /** The metric name. */
  name: string
  /** What the metric measures. */
  description?: string
  /** The unit of the reading (UCUM, e.g. `ms`). */
  unit?: string
  /** The reading. */
  value: number
  /** `int` sends the reading as an integer; anything else sends a double. */
  valueType?: 'int' | 'double'
  /** When the reading was taken, in milliseconds since the Unix epoch. */
  timeUnixMs: number
  /** The reading's attributes. */
  attributes?: OtlpAttributes
}

/** One finished span waiting to be exported. */
export interface OtlpSpanRecord {
  /** The trace ID: 32 hex characters (see `generateTraceId`). */
  traceId: string
  /** The span ID: 16 hex characters (see `generateSpanId`). */
  spanId: string
  /** The parent span's ID; leave out for a root span. */
  parentSpanId?: string
  /** The span name. */
  name: string
  /** The span kind. Defaults to internal (`1`). */
  kind?: OtlpSpanKind
  /** When the span started, in milliseconds since the Unix epoch. */
  startTimeUnixMs: number
  /** When the span ended, in milliseconds since the Unix epoch. */
  endTimeUnixMs: number
  /** The span's attributes. */
  attributes?: OtlpAttributes
  /** The span's status; leave out for unset. */
  status?: OtlpSpanStatus
}

/**
 * The error body an OTLP/HTTP endpoint answers a failed export with (a
 * `google.rpc.Status`). Both fields are optional on the wire.
 */
export interface OpenTelemetryErrorBody {
  /** The gRPC status code, when the endpoint sent one. */
  code: number | undefined
  /** The endpoint's developer-facing error message, when it sent one. */
  message: string | undefined
}

/** What an accepted export request reported. */
export interface OtlpExportResult {
  /** How many data points or spans the request carried. */
  sent: number
  /** How many of them the endpoint rejected (OTLP partial success). */
  rejected: number
  /** The endpoint's warning or rejection message, when it sent one. */
  message?: string
}

/**
 * Where and how to export. Every field is optional and overrides the
 * matching `OTEL_*` environment variable, which is read on each export.
 */
export interface OtlpExportConfig {
  /**
   * The OTLP/HTTP base URL, without `/v1/metrics` or `/v1/traces` (a URL
   * that ends in one is refused). Overrides `OTEL_EXPORTER_OTLP_ENDPOINT`;
   * the default is `http://localhost:4318`.
   */
  endpoint?: string
  /** The `service.name` resource attribute. Overrides `OTEL_SERVICE_NAME`. */
  serviceName?: string
  /** Request headers, added over those in `OTEL_EXPORTER_OTLP_HEADERS`. */
  headers?: Record<string, string>
  /** Resource attributes, added over those in `OTEL_RESOURCE_ATTRIBUTES`. */
  resourceAttributes?: OtlpAttributes
  /**
   * How long one export request may take, in milliseconds, from 1 to
   * 2147483647. Defaults to 10000; any other value fails the export with a
   * `RangeError` naming this option.
   */
  exportTimeoutMs?: number
}

/**
 * Configuration options for the OpenTelemetry monitoring provider.
 * `createProvider()` throws a `RangeError` naming the option when a number
 * is out of range (`NaN` included, e.g. `Number()` of an unset variable):
 * leave an option out to get its default.
 */
export interface OpenTelemetryMonitoringOptions extends OtlpExportConfig {
  /**
   * Timeout in milliseconds for each individual check before it is
   * considered 'down', from 1 to 2147483647. Defaults to 10000.
   */
  checkTimeoutMs?: number
  /**
   * How long buffered telemetry waits before it is exported, in milliseconds,
   * from 0 to 2147483647. Defaults to 5000. `0` turns the timer off:
   * telemetry is then exported only by `flush()`, `shutdown()` or a full
   * batch (and with no timer to back off, a full batch is sent even while
   * the endpoint is failing).
   */
  flushIntervalMs?: number
  /** The most data points or spans one export request carries: a whole number, at least 1. Defaults to 512. */
  maxBatchSize?: number
  /**
   * The most data points (and the most spans) kept while the endpoint cannot
   * be reached; the oldest are dropped first. A whole number, at least 1;
   * a value below `maxBatchSize` is raised to it. Defaults to 2048.
   */
  maxQueueSize?: number
  /** Set to `false` to send no metrics (an endpoint that only takes traces). */
  metrics?: boolean
  /** Set to `false` to send no traces (an endpoint that only takes metrics). */
  traces?: boolean
}

/**
 * The monitoring provider this bond returns: the core `MonitoringProvider`
 * plus the two calls that control the export buffer.
 */
export interface OpenTelemetryMonitoringProvider extends MonitoringProvider {
  /**
   * Exports everything buffered now, after any export already running.
   * Rejects when the export fails: with an `OpenTelemetryApiError` for a
   * non-2xx answer, the tagged config error when `OTEL_SERVICE_NAME` is
   * missing, or the network error.
   *
   * @returns A promise that settles when the export has finished.
   */
  flush(): Promise<void>

  /**
   * Stops the flush timer and exports what is still buffered. Never rejects
   * (a failed last export is logged), so it is safe in a signal handler.
   * Health checks keep working afterwards; they record no more telemetry.
   *
   * @returns A promise that resolves when the last export has finished.
   */
  shutdown(): Promise<void>
}
