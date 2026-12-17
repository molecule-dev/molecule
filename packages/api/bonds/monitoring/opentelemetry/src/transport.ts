/**
 * OTLP/HTTP JSON exporter — a thin `fetch` wrapper around `POST /v1/metrics`
 * and `POST /v1/traces`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  parseKeyValueEntries,
  parseKeyValueList,
  serializeMetrics,
  serializeSpans,
  toAnyValue,
} from './otlp.js'
import type {
  OpenTelemetryErrorBody,
  OtlpAttributes,
  OtlpExportConfig,
  OtlpExportResult,
  OtlpGaugeSample,
  OtlpKeyValue,
  OtlpResource,
  OtlpSpanRecord,
} from './types.js'

/**
 * The OTLP/HTTP base URL used when none is configured: a Collector on the
 * same host. Override with `OTEL_EXPORTER_OTLP_ENDPOINT`.
 */
export const OPENTELEMETRY_DEFAULT_BASE_URL = 'http://localhost:4318'

/** The path metrics are posted to, relative to the base URL. */
export const OTLP_METRICS_PATH = 'v1/metrics'

/** The path traces are posted to, relative to the base URL. */
export const OTLP_TRACES_PATH = 'v1/traces'

/** How long one export request may take when `exportTimeoutMs` is not set, in milliseconds. */
export const OPENTELEMETRY_DEFAULT_EXPORT_TIMEOUT_MS = 10000

/**
 * The HTTP statuses OTLP says a client should retry. Every other 4xx or 5xx
 * must not be retried.
 */
export const OTLP_RETRYABLE_STATUS_CODES: readonly number[] = [408, 429, 502, 503, 504]

/** The bond name on this package's `bond.failure` telemetry. */
const BOND_NAME = 'monitoring-opentelemetry'

/** The longest slice of a non-JSON error response kept in an error message. */
const MAX_RAW_DETAIL_LENGTH = 500

/** A valid HTTP header name: one or more token characters (RFC 9110). */
const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** A header value `fetch` accepts: no NUL, no line break, no character beyond one byte. */
const HTTP_HEADER_VALUE = /^[^\0\r\n\u0100-\uffff]*$/

/** A base URL that already ends in a signal path (`.../v1/metrics`, `.../v1/traces/`). */
const SIGNAL_PATH_SUFFIX = /\/v1\/(?:metrics|traces|logs)\/?$/

/**
 * The longest delay a Node timer honors. A longer one (or `Infinity`) fires
 * after 1 ms instead, and `AbortSignal.timeout` refuses it.
 */
export const OPENTELEMETRY_MAX_TIMER_MS = 2147483647

/**
 * A non-2xx response from the OTLP/HTTP endpoint.
 *
 * `status` is the HTTP status, `code` is the gRPC status code from the
 * `google.rpc.Status` body when it carried one, and `body` is the parsed
 * error body. `retryable` says whether OTLP allows sending the same data
 * again (408, 429, 502, 503, 504), and `retryAfterMs` is the endpoint's
 * `Retry-After` wait when it sent one with a retryable status. Deliberately
 * NOT tagged with `statusCode` / `errorKey`: the status describes OUR request
 * to the telemetry endpoint (a 401 is a bad token, a 404 a signal the
 * endpoint does not take), not the caller's request to the app, so the API
 * middleware must fall through to its generic 500 rather than echo it.
 */
export class OpenTelemetryApiError extends Error {
  /** HTTP status of the endpoint's response. */
  readonly status: number
  /** The gRPC status code from the body, when present. */
  readonly code: number | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: OpenTelemetryErrorBody | undefined
  /** Whether OTLP allows retrying the request. */
  readonly retryable: boolean
  /** How long the endpoint asked to wait before retrying, in milliseconds. */
  readonly retryAfterMs: number | undefined

  /**
   * Builds the error from a non-2xx OTLP/HTTP response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body carried no message).
   * @param retryAfterMs - The `Retry-After` wait in milliseconds, if the response named one.
   */
  constructor(
    status: number,
    body: OpenTelemetryErrorBody | undefined,
    rawBody: string,
    retryAfterMs?: number,
  ) {
    const detail =
      body?.message || rawBody.trim().slice(0, MAX_RAW_DETAIL_LENGTH) || 'no response body'
    super(
      `OpenTelemetry OTLP error ${status}${body?.code === undefined ? '' : ` (code ${body.code})`}: ${detail}`,
    )
    this.name = 'OpenTelemetryApiError'
    this.status = status
    this.code = body?.code
    this.body = body
    this.retryable = OTLP_RETRYABLE_STATUS_CODES.includes(status)
    this.retryAfterMs = this.retryable ? retryAfterMs : undefined
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to the `google.rpc.Status` fields used here.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): OpenTelemetryErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    code: typeof parsed.code === 'number' ? parsed.code : undefined,
    message: typeof parsed.message === 'string' ? parsed.message : undefined,
  }
}

/**
 * Reads a `Retry-After` header: a number of seconds or an HTTP date.
 * @param value - The header value, or `null` when the response had none.
 * @param now - The current time in milliseconds since the Unix epoch.
 * @returns The wait in milliseconds, or `undefined` when the header is absent or unreadable.
 */
const parseRetryAfter = (value: string | null, now: number): number | undefined => {
  const text = value?.trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const date = Date.parse(text)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

/**
 * Reads a rejected-item count from an OTLP partial-success body. OTLP JSON
 * writes 64-bit integers as decimal strings but receivers also send numbers.
 * @param value - The `rejectedDataPoints` / `rejectedSpans` field.
 * @returns The count, or `0` when the field is absent or unreadable.
 */
const toCount = (value: unknown): number => {
  const count = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0
}

/**
 * Builds the error for a base URL this bond will not post to. The message
 * names where the URL came from but never echoes it: a rejected one may
 * embed credentials.
 * @param source - Where the URL came from (`OTEL_EXPORTER_OTLP_ENDPOINT` or the `endpoint` option).
 * @returns The error to throw.
 */
const invalidEndpointError = (source: string): TypeError =>
  new TypeError(
    `${source} must be an http(s) URL with no username or password in it ` +
      '(send credentials as a header instead), e.g. http://localhost:4318.',
  )

/**
 * Resolves the URL one signal is posted to. The base URL comes from
 * `config.endpoint`, then `OTEL_EXPORTER_OTLP_ENDPOINT` (read on each call, so
 * late secrets resolution is honored), then
 * {@link OPENTELEMETRY_DEFAULT_BASE_URL}; the signal path is appended to its
 * path as OTLP specifies (`http://host:4318/otlp/` posts metrics to
 * `http://host:4318/otlp/v1/metrics`), keeping any query string.
 *
 * @param path - The signal path: {@link OTLP_METRICS_PATH} or {@link OTLP_TRACES_PATH}.
 * @param config - Export overrides.
 * @returns The full URL of the signal's endpoint.
 * @throws {TypeError} When the base URL is not an http(s) URL, embeds a username or password, or already ends in a signal path such as `/v1/metrics`.
 */
export const resolveSignalUrl = (path: string, config?: OtlpExportConfig): string => {
  const fromOption = config?.endpoint?.trim()
  const source = fromOption ? 'The endpoint option' : 'OTEL_EXPORTER_OTLP_ENDPOINT'
  const base =
    fromOption || process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || OPENTELEMETRY_DEFAULT_BASE_URL
  if (!URL.canParse(base)) throw invalidEndpointError(source)
  const url = new URL(base)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw invalidEndpointError(source)
  }
  const suffix = SIGNAL_PATH_SUFFIX.exec(url.pathname)
  if (suffix) {
    // A per-signal URL here would post to `/v1/metrics/v1/metrics`, which
    // every endpoint answers with a 404 on every flush.
    throw new TypeError(
      `${source} is the OTLP/HTTP base URL: remove the trailing ${suffix[0]} from it ` +
        '(this bond appends /v1/metrics and /v1/traces itself), e.g. http://localhost:4318.',
    )
  }
  url.pathname = `${url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`}${path}`
  url.hash = ''
  return url.href
}

/**
 * Throws when a header would not be a valid HTTP header. Checked here rather
 * than left to `Headers`: the runtime's own error quotes the header, which may
 * be a credential, so it is named by position only.
 * @param name - The header name.
 * @param value - The header value.
 * @param label - Where the header was written, e.g. `OTEL_EXPORTER_OTLP_HEADERS entry 2`.
 * @param hint - How to write the header correctly at that place.
 */
const assertValidHeader = (name: string, value: string, label: string, hint: string): void => {
  if (HTTP_HEADER_NAME.test(name) && HTTP_HEADER_VALUE.test(value)) return
  throw new TypeError(
    `${label} is not a valid HTTP header: use only letters, digits, "-", "." and "_" in a name, ` +
      `and no line break or character above U+00FF in a value. ${hint}`,
  )
}

/**
 * Resolves the request headers: those in `OTEL_EXPORTER_OTLP_HEADERS` (read
 * on each call), then `config.headers` over them, then the JSON content type
 * OTLP requires.
 *
 * @param config - Export overrides.
 * @returns The headers of an export request.
 * @throws {TypeError} When a header name or value is not valid HTTP (naming the variable entry or `headers` option entry it came from), or the variable is not a `key=value` list.
 */
export const resolveHeaders = (config?: OtlpExportConfig): Headers => {
  const configured = new Map<string, { value: string; label: string; hint: string }>()
  const fromEnv = parseKeyValueEntries(
    process.env.OTEL_EXPORTER_OTLP_HEADERS,
    'OTEL_EXPORTER_OTLP_HEADERS',
  )
  for (const { key, value, position } of fromEnv) {
    configured.set(key, {
      value,
      label: `OTEL_EXPORTER_OTLP_HEADERS entry ${position}`,
      hint: 'Write the list as key1=value1,key2=value2 on one line and percent-encode anything else (a space is %20).',
    })
  }
  for (const [index, [key, value]] of Object.entries(config?.headers ?? {}).entries()) {
    configured.set(key, {
      value,
      label: `The headers option entry ${index + 1}`,
      hint: 'Pass each header as a plain name and value; nothing is percent-decoded there.',
    })
  }
  const headers = new Headers()
  for (const [name, { value, label, hint }] of configured) {
    assertValidHeader(name, value, label, hint)
    headers.set(name, value)
  }
  headers.set('Content-Type', 'application/json')
  return headers
}

/**
 * Resolves how long one export request may take: `config.exportTimeoutMs`, or
 * {@link OPENTELEMETRY_DEFAULT_EXPORT_TIMEOUT_MS} when it is not set. A
 * fractional value is rounded up (`AbortSignal.timeout` takes whole numbers).
 *
 * @param config - Export overrides.
 * @returns The timeout in whole milliseconds.
 * @throws {RangeError} When `exportTimeoutMs` is not a number from 1 to {@link OPENTELEMETRY_MAX_TIMER_MS}.
 */
export const resolveExportTimeoutMs = (config?: OtlpExportConfig): number => {
  const value = config?.exportTimeoutMs
  if (value === undefined) return OPENTELEMETRY_DEFAULT_EXPORT_TIMEOUT_MS
  if (!Number.isFinite(value) || value < 1 || value > OPENTELEMETRY_MAX_TIMER_MS) {
    throw new RangeError(
      `exportTimeoutMs must be a number of milliseconds from 1 to ${OPENTELEMETRY_MAX_TIMER_MS}; ` +
        `got ${String(value)}. Leave it out for the default (${OPENTELEMETRY_DEFAULT_EXPORT_TIMEOUT_MS}).`,
    )
  }
  return Math.ceil(value)
}

/**
 * Reads the service name an attributes object carries, if it is a non-blank string.
 * @param attributes - Resource attributes.
 * @returns The trimmed `service.name`, or `undefined`.
 */
const serviceNameOf = (attributes: OtlpAttributes | undefined): string | undefined => {
  const name = attributes?.['service.name']
  return typeof name === 'string' && name.trim() ? name.trim() : undefined
}

/**
 * Resolves the resource every export is sent under. Attributes come from
 * `OTEL_RESOURCE_ATTRIBUTES` (read on each call) with `config.resourceAttributes`
 * over them. `service.name` is always first and comes from, in order:
 * `config.serviceName`, `config.resourceAttributes`, `OTEL_SERVICE_NAME`, then
 * `service.name` in `OTEL_RESOURCE_ATTRIBUTES`.
 *
 * @param config - Export overrides.
 * @returns The OTLP resource.
 * @throws {Error} The tagged config-missing error (503, `config.notConfigured`) when no service name is configured.
 * @throws {TypeError} When `OTEL_RESOURCE_ATTRIBUTES` is not a `key=value` list.
 */
export const resolveResource = (config?: OtlpExportConfig): OtlpResource => {
  const fromEnv = parseKeyValueList(
    process.env.OTEL_RESOURCE_ATTRIBUTES,
    'OTEL_RESOURCE_ATTRIBUTES',
  )
  const serviceName =
    config?.serviceName?.trim() ||
    serviceNameOf(config?.resourceAttributes) ||
    process.env.OTEL_SERVICE_NAME?.trim() ||
    serviceNameOf(fromEnv)
  if (!serviceName) {
    // Tagged config-missing error → an actionable message naming the key,
    // instead of telemetry filed under an anonymous `unknown_service`.
    throw configNotConfiguredError('OTEL_SERVICE_NAME', 'OpenTelemetry export')
  }
  const others: OtlpAttributes = { ...fromEnv, ...config?.resourceAttributes }
  const attributes: OtlpKeyValue[] = [{ key: 'service.name', value: toAnyValue(serviceName) }]
  for (const [key, value] of Object.entries(others)) {
    if (key !== 'service.name' && value !== undefined) {
      attributes.push({ key, value: toAnyValue(value) })
    }
  }
  return { attributes }
}

/**
 * Posts one OTLP JSON body. Environment is read INSIDE this call — never at
 * import time — so an `OTEL_*` value resolved into `process.env` after this
 * module is imported (a secrets bond resolving at startup) is the value used
 * on the next export.
 *
 * @param path - The signal path.
 * @param body - The request body.
 * @param config - Export overrides.
 * @returns The parsed response body, or `undefined` when it was empty or not JSON.
 */
const post = async (path: string, body: unknown, config?: OtlpExportConfig): Promise<unknown> => {
  const response = await fetch(resolveSignalUrl(path, config), {
    method: 'POST',
    redirect: 'error',
    headers: resolveHeaders(config),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(resolveExportTimeoutMs(config)),
  })

  const text = await response.text()
  const parsed = parseJson(text)

  if (!response.ok) {
    throw new OpenTelemetryApiError(
      response.status,
      toErrorBody(parsed),
      text,
      parseRetryAfter(response.headers.get('Retry-After'), Date.now()),
    )
  }

  return parsed
}

/**
 * Reads what an accepted export reported: OTLP answers 200 with a
 * `partialSuccess` object when it rejected some items or has a warning.
 *
 * @param parsed - The parsed response body.
 * @param sent - How many items the request carried.
 * @param rejectedField - The body field that counts rejected items for this signal.
 * @returns The export result.
 */
const toExportResult = (
  parsed: unknown,
  sent: number,
  rejectedField: 'rejectedDataPoints' | 'rejectedSpans',
): OtlpExportResult => {
  const partial = isRecord(parsed) && isRecord(parsed.partialSuccess) ? parsed.partialSuccess : {}
  const message = typeof partial.errorMessage === 'string' ? partial.errorMessage.trim() : ''
  return {
    sent,
    rejected: toCount(partial[rejectedField]),
    ...(message ? { message } : {}),
  }
}

/**
 * Names a failure's class for telemetry. Only the class is reported, never
 * the error's message: it can quote the endpoint's answer.
 *
 * @param error - The thrown value.
 * @returns The failure class name.
 */
const failureName = (error: unknown): string => {
  if (error instanceof OpenTelemetryApiError) return `OpenTelemetryHttp${error.status}`
  if (isRecord(error) && error.errorKey === 'config.notConfigured') {
    return 'OpenTelemetryConfigMissing'
  }
  if (isRecord(error) && error.name === 'TimeoutError') return 'OpenTelemetryTimeout'
  return 'OpenTelemetryError'
}

/**
 * Runs one export, reporting a failure (or a partial rejection) as
 * `bond.failure` telemetry before it reaches the caller.
 *
 * @param operation - The operation name on the telemetry.
 * @param run - The export.
 * @returns The export result.
 */
const tracked = async (
  operation: string,
  run: () => Promise<OtlpExportResult>,
): Promise<OtlpExportResult> => {
  try {
    const result = await run()
    if (result.rejected > 0) {
      trackBondFailure({
        bond: BOND_NAME,
        operation,
        error: { name: 'OpenTelemetryPartialSuccess' },
      })
    }
    return result
  } catch (error) {
    trackBondFailure({ bond: BOND_NAME, operation, error: { name: failureName(error) } })
    throw error
  }
}

/**
 * Exports gauge readings with one `POST /v1/metrics`. Nothing is configured
 * up front: the endpoint, headers and resource are resolved on every call.
 * An empty list sends no request.
 *
 * @param samples - The gauge readings to send.
 * @param config - Export overrides.
 * @returns How many data points were sent and how many the endpoint rejected.
 * @throws {OpenTelemetryApiError} When the endpoint answers with a non-2xx status.
 */
export const exportMetrics = (
  samples: OtlpGaugeSample[],
  config?: OtlpExportConfig,
): Promise<OtlpExportResult> =>
  tracked('exportMetrics', async () => {
    if (samples.length === 0) return { sent: 0, rejected: 0 }
    const body = serializeMetrics(resolveResource(config), samples)
    const parsed = await post(OTLP_METRICS_PATH, body, config)
    return toExportResult(parsed, samples.length, 'rejectedDataPoints')
  })

/**
 * Exports finished spans with one `POST /v1/traces`. Nothing is configured
 * up front: the endpoint, headers and resource are resolved on every call.
 * An empty list sends no request.
 *
 * @param spans - The finished spans to send.
 * @param config - Export overrides.
 * @returns How many spans were sent and how many the endpoint rejected.
 * @throws {OpenTelemetryApiError} When the endpoint answers with a non-2xx status.
 */
export const exportTraces = (
  spans: OtlpSpanRecord[],
  config?: OtlpExportConfig,
): Promise<OtlpExportResult> =>
  tracked('exportTraces', async () => {
    if (spans.length === 0) return { sent: 0, rejected: 0 }
    const body = serializeSpans(resolveResource(config), spans)
    const parsed = await post(OTLP_TRACES_PATH, body, config)
    return toExportResult(parsed, spans.length, 'rejectedSpans')
  })
