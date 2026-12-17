/**
 * Tests for the OTLP/HTTP JSON exporter: how the endpoint, headers, resource
 * and timeout are resolved from options and the `OTEL_*` variables, the
 * requests `exportMetrics` / `exportTraces` send, how failures map to
 * `OpenTelemetryApiError`, and the `bond.failure` telemetry each failure class
 * reports.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  exportMetrics,
  exportTraces,
  OPENTELEMETRY_DEFAULT_BASE_URL,
  OPENTELEMETRY_DEFAULT_EXPORT_TIMEOUT_MS,
  OPENTELEMETRY_MAX_TIMER_MS,
  OpenTelemetryApiError,
  OTLP_METRICS_PATH,
  OTLP_RETRYABLE_STATUS_CODES,
  OTLP_TRACES_PATH,
  resolveExportTimeoutMs,
  resolveHeaders,
  resolveResource,
  resolveSignalUrl,
} from '../transport.js'
import type { OtlpGaugeSample, OtlpSpanRecord } from '../types.js'
import { accepted, capturedRequest, clearOtelEnv, failed, mockFetch } from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

/** 2026-12-17T12:00:00.000Z in milliseconds (whole seconds, for HTTP dates). */
const T = 1797508800000

/** One status reading, as the provider buffers it. */
const SAMPLE: OtlpGaugeSample = {
  name: 'molecule.health.status',
  description: 'Overall health status: 0 operational, 1 degraded, 2 down.',
  value: 0,
  valueType: 'int',
  timeUnixMs: T,
}

/** One finished root span. */
const SPAN: OtlpSpanRecord = {
  traceId: '0123456789abcdef0123456789abcdef',
  spanId: '0123456789abcdef',
  name: 'health.runAll',
  startTimeUnixMs: T,
  endTimeUnixMs: T + 3,
}

/**
 * Runs a call that must throw and returns what it threw.
 * @param run - The call.
 * @returns The thrown value.
 */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

/**
 * Awaits a promise that must reject and returns the rejection reason.
 * @param promise - The promise.
 * @returns The rejection reason.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  clearOtelEnv()
  vi.stubEnv('OTEL_SERVICE_NAME', 'checkout-api')
  mockFetch.mockImplementation(async () => accepted())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('constants', () => {
  it('match the OTLP/HTTP defaults and retry rules', () => {
    expect(OPENTELEMETRY_DEFAULT_BASE_URL).toBe('http://localhost:4318')
    expect(OTLP_METRICS_PATH).toBe('v1/metrics')
    expect(OTLP_TRACES_PATH).toBe('v1/traces')
    expect(OPENTELEMETRY_DEFAULT_EXPORT_TIMEOUT_MS).toBe(10000)
    expect(OPENTELEMETRY_MAX_TIMER_MS).toBe(2 ** 31 - 1)
    expect(OTLP_RETRYABLE_STATUS_CODES).toEqual([408, 429, 502, 503, 504])
  })
})

describe('resolveSignalUrl', () => {
  it('defaults to a Collector on localhost:4318', () => {
    expect(resolveSignalUrl(OTLP_METRICS_PATH)).toBe('http://localhost:4318/v1/metrics')
    expect(resolveSignalUrl(OTLP_TRACES_PATH)).toBe('http://localhost:4318/v1/traces')
  })

  it('reads OTEL_EXPORTER_OTLP_ENDPOINT on each call', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'https://otlp.example.com')
    expect(resolveSignalUrl(OTLP_TRACES_PATH)).toBe('https://otlp.example.com/v1/traces')

    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', ' https://other.example.com:4318 ')
    expect(resolveSignalUrl(OTLP_TRACES_PATH)).toBe('https://other.example.com:4318/v1/traces')
  })

  it('appends the signal path to a base path, with or without a trailing slash', () => {
    expect(resolveSignalUrl(OTLP_METRICS_PATH, { endpoint: 'http://c:4318/otlp' })).toBe(
      'http://c:4318/otlp/v1/metrics',
    )
    expect(resolveSignalUrl(OTLP_METRICS_PATH, { endpoint: 'http://c:4318/otlp/' })).toBe(
      'http://c:4318/otlp/v1/metrics',
    )
  })

  it('keeps a query string after the signal path and drops a fragment', () => {
    expect(
      resolveSignalUrl(OTLP_METRICS_PATH, { endpoint: 'https://otlp.example.com/otlp?tenant=a' }),
    ).toBe('https://otlp.example.com/otlp/v1/metrics?tenant=a')
    expect(resolveSignalUrl(OTLP_METRICS_PATH, { endpoint: 'http://c:4318/#x' })).toBe(
      'http://c:4318/v1/metrics',
    )
  })

  it('prefers the endpoint option, and ignores a blank one', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'https://env.example.com')

    expect(resolveSignalUrl(OTLP_METRICS_PATH, { endpoint: 'https://option.example.com' })).toBe(
      'https://option.example.com/v1/metrics',
    )
    expect(resolveSignalUrl(OTLP_METRICS_PATH, { endpoint: '   ' })).toBe(
      'https://env.example.com/v1/metrics',
    )
  })

  it('refuses a value that is not a URL, naming the variable', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'not a url')

    expect(() => resolveSignalUrl(OTLP_METRICS_PATH)).toThrow(
      new TypeError(
        'OTEL_EXPORTER_OTLP_ENDPOINT must be an http(s) URL with no username or password in it ' +
          '(send credentials as a header instead), e.g. http://localhost:4318.',
      ),
    )
  })

  it('names the endpoint option when the bad value came from it', () => {
    expect(() => resolveSignalUrl(OTLP_METRICS_PATH, { endpoint: 'ftp://c:4318' })).toThrow(
      /^The endpoint option must be an http\(s\) URL/,
    )
  })

  it('refuses a URL with credentials and never echoes them', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'https://' + 'user:hunter2' + '@otlp.example.com')

    const error = thrownBy(() => resolveSignalUrl(OTLP_METRICS_PATH))

    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).not.toContain('hunter2')
    expect(String(error)).not.toContain('otlp.example.com')
  })

  it.each([
    ['http://c:4318/v1/metrics', '/v1/metrics'],
    ['http://c:4318/v1/traces/', '/v1/traces/'],
    ['https://otlp.example.com/otlp/v1/logs', '/v1/logs'],
  ])('refuses the per-signal URL %s, naming the suffix to remove', (endpoint, suffix) => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', endpoint)

    expect(() => resolveSignalUrl(OTLP_METRICS_PATH)).toThrow(
      new TypeError(
        `OTEL_EXPORTER_OTLP_ENDPOINT is the OTLP/HTTP base URL: remove the trailing ${suffix} from it ` +
          '(this bond appends /v1/metrics and /v1/traces itself), e.g. http://localhost:4318.',
      ),
    )
  })
})

describe('resolveHeaders', () => {
  it('sends only the JSON content type when no headers are configured', () => {
    const headers = resolveHeaders()

    expect([...headers.entries()]).toEqual([['content-type', 'application/json']])
  })

  it('parses and percent-decodes OTEL_EXPORTER_OTLP_HEADERS on each call', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'Authorization=Bearer%20abc, x-tenant = acme ,')
    expect(resolveHeaders().get('authorization')).toBe('Bearer abc')
    expect(resolveHeaders().get('x-tenant')).toBe('acme')

    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'Authorization=Bearer%20rotated')
    expect(resolveHeaders().get('authorization')).toBe('Bearer rotated')
    expect(resolveHeaders().get('x-tenant')).toBeNull()
  })

  it('puts the headers option over the variable, case-insensitively', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=Bearer%20env,x-env=1')

    const headers = resolveHeaders({ headers: { Authorization: 'Bearer option', 'x-option': '2' } })

    expect(headers.get('authorization')).toBe('Bearer option')
    expect(headers.get('x-env')).toBe('1')
    expect(headers.get('x-option')).toBe('2')
  })

  it('always sends application/json, whatever was configured', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'content-type=text/plain')

    expect(
      resolveHeaders({ headers: { 'Content-Type': 'application/x-protobuf' } }).get('content-type'),
    ).toBe('application/json')
  })

  it('accepts Latin-1 header values', () => {
    const value = `caf${String.fromCodePoint(0xe9)}`

    expect(resolveHeaders({ headers: { 'x-name': value } }).get('x-name')).toBe(value)
  })

  it('names the variable entry by its real position (blank entries count)', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'a=1,,bad name=x')

    const error = thrownBy(() => resolveHeaders())

    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).toContain('OTEL_EXPORTER_OTLP_HEADERS entry 3 is not a valid HTTP header')
    expect(String(error)).toContain('percent-encode anything else (a space is %20)')
  })

  it('never echoes a header value it refuses (it is usually a credential)', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'Authorization=Bearer%0Atop-secret-token')

    const error = thrownBy(() => resolveHeaders())

    expect(String(error)).toContain('OTEL_EXPORTER_OTLP_HEADERS entry 1 is not a valid HTTP header')
    expect(String(error)).not.toContain('top-secret-token')
  })

  it('names the headers option entry, not the variable, when the bad header came from it', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'x-env=1')

    const error = thrownBy(() =>
      resolveHeaders({ headers: { 'x-ok': '1', 'x-bad': `snow${String.fromCodePoint(0x2603)}` } }),
    )

    expect(error).toBeInstanceOf(TypeError)
    expect(String(error)).toContain('The headers option entry 2 is not a valid HTTP header')
    expect(String(error)).toContain('nothing is percent-decoded there')
    expect(String(error)).not.toContain('OTEL_EXPORTER_OTLP_HEADERS')
  })

  it('refuses a variable that is not a key=value list', () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'Bearer abc')

    expect(() => resolveHeaders()).toThrow(
      'OTEL_EXPORTER_OTLP_HEADERS entry 1 is not a key=value pair',
    )
  })
})

describe('resolveResource', () => {
  it('puts service.name from OTEL_SERVICE_NAME first, trimmed', () => {
    vi.stubEnv('OTEL_SERVICE_NAME', '  checkout-api  ')

    expect(resolveResource()).toEqual({
      attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }],
    })
  })

  it('adds OTEL_RESOURCE_ATTRIBUTES, then the resourceAttributes option over them', () => {
    vi.stubEnv(
      'OTEL_RESOURCE_ATTRIBUTES',
      'deployment.environment=prod,service.version=1.2.3,service.name=from-attributes',
    )

    const resource = resolveResource({
      resourceAttributes: {
        'deployment.environment': 'staging',
        'host.count': 3,
        'feature.enabled': true,
        skipped: undefined,
      },
    })

    expect(resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'checkout-api' } },
      { key: 'deployment.environment', value: { stringValue: 'staging' } },
      { key: 'service.version', value: { stringValue: '1.2.3' } },
      { key: 'host.count', value: { intValue: '3' } },
      { key: 'feature.enabled', value: { boolValue: true } },
    ])
  })

  it.each([
    [
      'the serviceName option',
      { serviceName: 'option', resourceAttributes: { 'service.name': 'attribute' } },
      'option',
    ],
    [
      'service.name in the resourceAttributes option',
      { resourceAttributes: { 'service.name': 'attribute' } },
      'attribute',
    ],
    ['OTEL_SERVICE_NAME', { resourceAttributes: { 'service.name': 42 } }, 'checkout-api'],
  ])('takes service.name from %s first', (_source, config, expected) => {
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.name=from-variable')

    const attributes = resolveResource(config).attributes

    expect(attributes[0]).toEqual({ key: 'service.name', value: { stringValue: expected } })
    expect(attributes.filter(({ key }) => key === 'service.name')).toHaveLength(1)
  })

  it('falls back to service.name in OTEL_RESOURCE_ATTRIBUTES', () => {
    vi.stubEnv('OTEL_SERVICE_NAME', ' ')
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.name=from-variable')

    expect(resolveResource().attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'from-variable' } },
    ])
  })

  it('throws the tagged config-missing error naming OTEL_SERVICE_NAME when none is set', () => {
    vi.stubEnv('OTEL_SERVICE_NAME', undefined)

    const error = thrownBy(() => resolveResource())

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(error)).toContain('OTEL_SERVICE_NAME is not set')
    expect(String(error)).toContain('OpenTelemetry export is disabled')
    expect(String(error)).toContain(
      'https://opentelemetry.io/docs/languages/sdk-configuration/general/',
    )
  })

  it('refuses an OTEL_RESOURCE_ATTRIBUTES that is not a key=value list', () => {
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'prod')

    expect(() => resolveResource()).toThrow(
      'OTEL_RESOURCE_ATTRIBUTES entry 1 is not a key=value pair',
    )
  })
})

describe('resolveExportTimeoutMs', () => {
  it('defaults to 10000 ms and keeps a valid value', () => {
    expect(resolveExportTimeoutMs()).toBe(10000)
    expect(resolveExportTimeoutMs({ exportTimeoutMs: 2500 })).toBe(2500)
    expect(resolveExportTimeoutMs({ exportTimeoutMs: OPENTELEMETRY_MAX_TIMER_MS })).toBe(
      OPENTELEMETRY_MAX_TIMER_MS,
    )
  })

  it('rounds a fractional value up (AbortSignal.timeout takes whole numbers)', () => {
    expect(resolveExportTimeoutMs({ exportTimeoutMs: 1500.2 })).toBe(1501)
  })

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])(
    'refuses %s with a RangeError naming the option',
    (exportTimeoutMs) => {
      expect(() => resolveExportTimeoutMs({ exportTimeoutMs })).toThrow(
        new RangeError(
          `exportTimeoutMs must be a number of milliseconds from 1 to 2147483647; got ${String(exportTimeoutMs)}. ` +
            'Leave it out for the default (10000).',
        ),
      )
    },
  )
})

describe('exportMetrics', () => {
  it('POSTs the OTLP JSON metrics body to /v1/metrics', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')

    const result = await exportMetrics([SAMPLE])

    expect(result).toEqual({ sent: 1, rejected: 0 })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const { url, init, headers, body } = capturedRequest()
    expect(url).toBe('http://localhost:4318/v1/metrics')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(timeout).toHaveBeenCalledWith(10000)
    expect(headers.get('content-type')).toBe('application/json')
    expect(body).toEqual({
      resourceMetrics: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }],
          },
          scopeMetrics: [
            {
              scope: { name: '@molecule/api-monitoring-opentelemetry' },
              metrics: [
                {
                  name: 'molecule.health.status',
                  description: 'Overall health status: 0 operational, 1 degraded, 2 down.',
                  gauge: { dataPoints: [{ timeUnixNano: '1797508800000000000', asInt: '0' }] },
                },
              ],
            },
          ],
        },
      ],
    })
  })

  it('uses the endpoint, headers, resource and timeout options', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')

    await exportMetrics([SAMPLE], {
      endpoint: 'https://otlp.example.com/otlp',
      headers: { 'x-api-key': 'k' },
      serviceName: 'billing',
      resourceAttributes: { 'deployment.environment': 'prod' },
      exportTimeoutMs: 2500,
    })

    const { url, headers, body } = capturedRequest()
    expect(url).toBe('https://otlp.example.com/otlp/v1/metrics')
    expect(headers.get('x-api-key')).toBe('k')
    expect(timeout).toHaveBeenCalledWith(2500)
    expect(body).toMatchObject({
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'billing' } },
              { key: 'deployment.environment', value: { stringValue: 'prod' } },
            ],
          },
        },
      ],
    })
  })

  it('reads the environment on each export, never at import time', async () => {
    vi.stubEnv('OTEL_SERVICE_NAME', 'resolved-later')
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'https://late.example.com')
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'x-late=yes')

    await exportMetrics([SAMPLE])

    const { url, headers, body } = capturedRequest()
    expect(url).toBe('https://late.example.com/v1/metrics')
    expect(headers.get('x-late')).toBe('yes')
    expect(JSON.stringify(body)).toContain('"resolved-later"')
  })

  it('sends no request for an empty list', async () => {
    vi.stubEnv('OTEL_SERVICE_NAME', undefined)

    await expect(exportMetrics([])).resolves.toEqual({ sent: 0, rejected: 0 })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reports a partial success, as a string or a number count', async () => {
    mockFetch.mockResolvedValueOnce(
      accepted({ partialSuccess: { rejectedDataPoints: '2', errorMessage: ' unit mismatch ' } }),
    )

    await expect(exportMetrics([SAMPLE, SAMPLE, SAMPLE])).resolves.toEqual({
      sent: 3,
      rejected: 2,
      message: 'unit mismatch',
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportMetrics',
      error: { name: 'OpenTelemetryPartialSuccess' },
    })
  })

  it('reports a warning with no rejections without bond-failure telemetry', async () => {
    mockFetch.mockResolvedValueOnce(
      accepted({ partialSuccess: { errorMessage: 'deprecated field' } }),
    )

    await expect(exportMetrics([SAMPLE])).resolves.toEqual({
      sent: 1,
      rejected: 0,
      message: 'deprecated field',
    })
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it.each([
    ['an empty body', ''],
    ['a non-JSON body', 'OK'],
    ['an empty partialSuccess', '{"partialSuccess":{}}'],
    ['an unreadable count', '{"partialSuccess":{"rejectedDataPoints":"lots"}}'],
    ['a negative count', '{"partialSuccess":{"rejectedDataPoints":-4}}'],
  ])('treats %s on a 200 as a full success', async (_case, text) => {
    mockFetch.mockResolvedValueOnce(new Response(text, { status: 200 }))

    await expect(exportMetrics([SAMPLE])).resolves.toEqual({ sent: 1, rejected: 0 })
  })

  it('rejects with an OpenTelemetryApiError carrying the gRPC status body', async () => {
    mockFetch.mockResolvedValueOnce(failed(400, '{"code":3,"message":"invalid metric name"}'))

    const error = await rejectionOf(exportMetrics([SAMPLE]))

    expect(error).toBeInstanceOf(OpenTelemetryApiError)
    expect(error).toMatchObject({
      name: 'OpenTelemetryApiError',
      message: 'OpenTelemetry OTLP error 400 (code 3): invalid metric name',
      status: 400,
      code: 3,
      body: { code: 3, message: 'invalid metric name' },
      retryable: false,
      retryAfterMs: undefined,
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportMetrics',
      error: { name: 'OpenTelemetryHttp400' },
    })
  })

  it('is NOT tagged with statusCode/errorKey, so the API middleware answers a generic 500', async () => {
    mockFetch.mockResolvedValueOnce(failed(401, '{"code":16,"message":"unauthenticated"}'))

    const error = await rejectionOf(exportMetrics([SAMPLE]))

    expect(error).toBeInstanceOf(OpenTelemetryApiError)
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
  })
})

describe('OpenTelemetryApiError', () => {
  it('uses the raw text when the body is not JSON, capped at 500 characters', async () => {
    mockFetch.mockResolvedValueOnce(failed(500, `  <html>${'x'.repeat(600)}</html>`))

    const error = await rejectionOf(exportTraces([SPAN]))

    expect(error).toBeInstanceOf(OpenTelemetryApiError)
    if (!(error instanceof OpenTelemetryApiError)) return
    expect(error.body).toBeUndefined()
    expect(error.code).toBeUndefined()
    expect(error.message).toBe(
      `OpenTelemetry OTLP error 500: ${`<html>${'x'.repeat(600)}`.slice(0, 500)}`,
    )
  })

  it('uses the raw text when a JSON body has no message', async () => {
    mockFetch.mockResolvedValueOnce(failed(401, '{"code":16}'))

    await expect(exportTraces([SPAN])).rejects.toThrow(
      'OpenTelemetry OTLP error 401 (code 16): {"code":16}',
    )
  })

  it('says so when the response had no body', async () => {
    mockFetch.mockResolvedValueOnce(failed(404))

    await expect(exportTraces([SPAN])).rejects.toThrow(
      'OpenTelemetry OTLP error 404: no response body',
    )
  })

  it.each([408, 429, 502, 503, 504])('marks %s retryable', (status) => {
    expect(new OpenTelemetryApiError(status, undefined, '').retryable).toBe(true)
  })

  it.each([400, 401, 403, 404, 413, 500, 501])('marks %s not retryable', (status) => {
    expect(new OpenTelemetryApiError(status, undefined, '', 1000).retryable).toBe(false)
  })

  it('reads Retry-After in seconds on a retryable answer', async () => {
    mockFetch.mockResolvedValueOnce(failed(429, '', { 'Retry-After': '7' }))

    await expect(rejectionOf(exportTraces([SPAN]))).resolves.toMatchObject({
      status: 429,
      retryable: true,
      retryAfterMs: 7000,
    })
  })

  it('reads Retry-After as an HTTP date, never negative', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
    mockFetch
      .mockResolvedValueOnce(failed(503, '', { 'Retry-After': new Date(T + 30_000).toUTCString() }))
      .mockResolvedValueOnce(failed(503, '', { 'Retry-After': new Date(T - 30_000).toUTCString() }))

    await expect(rejectionOf(exportTraces([SPAN]))).resolves.toMatchObject({ retryAfterMs: 30000 })
    await expect(rejectionOf(exportTraces([SPAN]))).resolves.toMatchObject({ retryAfterMs: 0 })
  })

  it('ignores an unreadable Retry-After, and Retry-After on a non-retryable answer', async () => {
    mockFetch
      .mockResolvedValueOnce(failed(503, '', { 'Retry-After': 'soon' }))
      .mockResolvedValueOnce(failed(400, '', { 'Retry-After': '7' }))

    await expect(rejectionOf(exportTraces([SPAN]))).resolves.toMatchObject({
      retryable: true,
      retryAfterMs: undefined,
    })
    await expect(rejectionOf(exportTraces([SPAN]))).resolves.toMatchObject({
      retryable: false,
      retryAfterMs: undefined,
    })
  })
})

describe('exportTraces', () => {
  it('POSTs the OTLP JSON traces body to /v1/traces', async () => {
    const result = await exportTraces([SPAN])

    expect(result).toEqual({ sent: 1, rejected: 0 })
    const { url, init, body } = capturedRequest()
    expect(url).toBe('http://localhost:4318/v1/traces')
    expect(init.method).toBe('POST')
    expect(body).toEqual({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }],
          },
          scopeSpans: [
            {
              scope: { name: '@molecule/api-monitoring-opentelemetry' },
              spans: [
                {
                  traceId: '0123456789abcdef0123456789abcdef',
                  spanId: '0123456789abcdef',
                  name: 'health.runAll',
                  kind: 1,
                  startTimeUnixNano: '1797508800000000000',
                  endTimeUnixNano: '1797508800003000000',
                },
              ],
            },
          ],
        },
      ],
    })
  })

  it('reads rejectedSpans from a partial success', async () => {
    mockFetch.mockResolvedValueOnce(accepted({ partialSuccess: { rejectedSpans: 1 } }))

    await expect(exportTraces([SPAN, SPAN])).resolves.toEqual({ sent: 2, rejected: 1 })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportTraces',
      error: { name: 'OpenTelemetryPartialSuccess' },
    })
  })

  it('sends no request for an empty list', async () => {
    await expect(exportTraces([])).resolves.toEqual({ sent: 0, rejected: 0 })
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('bond-failure telemetry', () => {
  it('reports no failure for a successful export', async () => {
    await exportMetrics([SAMPLE])
    await exportTraces([SPAN])

    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reports a timeout as OpenTelemetryTimeout and rethrows it', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    mockFetch.mockRejectedValueOnce(timeout)

    await expect(exportTraces([SPAN])).rejects.toBe(timeout)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportTraces',
      error: { name: 'OpenTelemetryTimeout' },
    })
  })

  it('reports a network error as OpenTelemetryError and rethrows it', async () => {
    const network = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })
    mockFetch.mockRejectedValueOnce(network)

    await expect(exportMetrics([SAMPLE])).rejects.toBe(network)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportMetrics',
      error: { name: 'OpenTelemetryError' },
    })
  })

  it('reports a missing service name as OpenTelemetryConfigMissing, without a request', async () => {
    vi.stubEnv('OTEL_SERVICE_NAME', undefined)

    await expect(exportMetrics([SAMPLE])).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportMetrics',
      error: { name: 'OpenTelemetryConfigMissing' },
    })
  })

  it('refuses a bad endpoint, header or timeout before any request', async () => {
    await expect(exportMetrics([SAMPLE], { endpoint: 'mailto:a@b.c' })).rejects.toBeInstanceOf(
      TypeError,
    )
    await expect(exportMetrics([SAMPLE], { headers: { 'bad name': 'x' } })).rejects.toBeInstanceOf(
      TypeError,
    )
    await expect(exportMetrics([SAMPLE], { exportTimeoutMs: Number.NaN })).rejects.toBeInstanceOf(
      RangeError,
    )
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledTimes(3)
  })

  it('never puts the error message (which can quote the endpoint) in the telemetry', async () => {
    mockFetch.mockResolvedValueOnce(failed(403, '{"message":"token abc123 revoked"}'))

    await expect(exportMetrics([SAMPLE])).rejects.toThrow('token abc123 revoked')
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain('abc123')
  })
})
