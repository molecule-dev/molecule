/**
 * Tests for the telemetry half of the OpenTelemetry provider: the gauges and
 * spans each `runAll()` records, batch buffering and the flush timer, OTLP
 * retry rules (backoff, `Retry-After`, dropping refused batches), the queue
 * limit, `flush()` / `shutdown()` semantics, option validation and the logs
 * a failing endpoint writes.
 *
 * @module
 */

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((key: string, values?: Record<string, unknown>, options?: { defaultValue?: string }) => {
    let text = options?.defaultValue ?? key
    for (const [name, value] of Object.entries(values ?? {})) {
      text = text.replace(`{{${name}}}`, String(value))
    }
    return text
  }),
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { bond, unbond } from '@molecule/api-bond'
import type { CheckResult, HealthCheck } from '@molecule/api-monitoring'

import { toUnixNano } from '../otlp.js'
import {
  createProvider,
  OPENTELEMETRY_CHECK_LATENCY_METRIC,
  OPENTELEMETRY_CHECK_STATUS_METRIC,
  OPENTELEMETRY_HEALTH_STATUS_METRIC,
  OPENTELEMETRY_STATUS_VALUES,
} from '../provider.js'
import { OpenTelemetryApiError } from '../transport.js'
import type {
  OpenTelemetryMonitoringOptions,
  OpenTelemetryMonitoringProvider,
  OtlpExportMetricsServiceRequest,
  OtlpExportTraceServiceRequest,
  OtlpNumberDataPoint,
  OtlpSpan,
} from '../types.js'
import type { MockLogger } from './helpers.js'
import {
  accepted,
  bodiesFor,
  capturedRequest,
  clearOtelEnv,
  createMockLogger,
  deferred,
  failed,
  mockFetch,
  until,
} from './helpers.js'

/** 2026-12-17T12:00:00.000Z in milliseconds. */
const T = 1797508800000

/** `T` as OTLP nanoseconds. */
const T_NANO = '1797508800000000000'

/** Fake only the timer and clock: `setImmediate` stays real so `until()` can wait. */
const FAKE_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ['setTimeout', 'clearTimeout', 'Date'],
}

/**
 * Builds a check that resolves with a fixed result.
 * @param name - The check name.
 * @param category - The check category.
 * @param result - What the check resolves with.
 * @returns The health check.
 */
const makeCheck = (name: string, category: string, result: CheckResult): HealthCheck => ({
  name,
  category,
  check: vi.fn<() => Promise<CheckResult>>().mockResolvedValue(result),
})

/**
 * Reads every metrics request body sent so far.
 * @returns The bodies, in order.
 */
const metricsBodies = (): OtlpExportMetricsServiceRequest[] =>
  bodiesFor('/v1/metrics').map((body) => body as OtlpExportMetricsServiceRequest)

/**
 * Reads every traces request body sent so far.
 * @returns The bodies, in order.
 */
const tracesBodies = (): OtlpExportTraceServiceRequest[] =>
  bodiesFor('/v1/traces').map((body) => body as OtlpExportTraceServiceRequest)

/**
 * Flattens every data point sent so far.
 * @returns The data points, in send order.
 */
const sentDataPoints = (): OtlpNumberDataPoint[] =>
  metricsBodies().flatMap((body) =>
    body.resourceMetrics.flatMap((resource) =>
      resource.scopeMetrics.flatMap((scope) =>
        scope.metrics.flatMap((metric) => metric.gauge.dataPoints),
      ),
    ),
  )

/**
 * Flattens every span sent so far.
 * @returns The spans, in send order.
 */
const sentSpans = (): OtlpSpan[] =>
  tracesBodies().flatMap((body) =>
    body.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)),
  )

let logger: MockLogger
let created: OpenTelemetryMonitoringProvider[] = []

/**
 * Creates a provider with the timer off (exports run on `flush()` or a full
 * batch), shut down after the test.
 * @param options - Options over the test defaults.
 * @returns The provider.
 */
const make = (options: OpenTelemetryMonitoringOptions = {}): OpenTelemetryMonitoringProvider => {
  const provider = createProvider({ flushIntervalMs: 0, ...options })
  created.push(provider)
  return provider
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  clearOtelEnv()
  vi.stubEnv('OTEL_SERVICE_NAME', 'checkout-api')
  mockFetch.mockImplementation(async () => accepted())
  logger = createMockLogger()
  bond('logger', logger)
})

afterEach(async () => {
  mockFetch.mockImplementation(async () => accepted())
  await Promise.all(created.map((provider) => provider.shutdown()))
  created = []
  unbond('logger')
  // Spies first: restoring a setTimeout spy after useRealTimers() would put the fake back.
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('constants', () => {
  it('name the gauges and map statuses so that > 0 means not operational', () => {
    expect(OPENTELEMETRY_HEALTH_STATUS_METRIC).toBe('molecule.health.status')
    expect(OPENTELEMETRY_CHECK_STATUS_METRIC).toBe('molecule.health.check.status')
    expect(OPENTELEMETRY_CHECK_LATENCY_METRIC).toBe('molecule.health.check.latency')
    expect(OPENTELEMETRY_STATUS_VALUES).toEqual({ operational: 0, degraded: 1, down: 2 })
  })
})

describe('recorded telemetry', () => {
  /**
   * Runs one health check round at a frozen clock and flushes it.
   * @returns The provider.
   */
  const runAndFlush = async (): Promise<OpenTelemetryMonitoringProvider> => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational', latencyMs: 12 }))
    provider.register(makeCheck('stripe', 'external', { status: 'down', message: 'refused' }))
    await provider.runAll()
    await provider.flush()
    return provider
  }

  it('exports the overall and per-check status and latency gauges to /v1/metrics', async () => {
    await runAndFlush()

    expect(metricsBodies()).toEqual([
      {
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
                    gauge: { dataPoints: [{ timeUnixNano: T_NANO, asInt: '2' }] },
                  },
                  {
                    name: 'molecule.health.check.status',
                    description: 'Health check status: 0 operational, 1 degraded, 2 down.',
                    gauge: {
                      dataPoints: [
                        {
                          attributes: [
                            { key: 'molecule.health.check.name', value: { stringValue: 'db' } },
                            {
                              key: 'molecule.health.check.category',
                              value: { stringValue: 'infrastructure' },
                            },
                          ],
                          timeUnixNano: T_NANO,
                          asInt: '0',
                        },
                        {
                          attributes: [
                            { key: 'molecule.health.check.name', value: { stringValue: 'stripe' } },
                            {
                              key: 'molecule.health.check.category',
                              value: { stringValue: 'external' },
                            },
                          ],
                          timeUnixNano: T_NANO,
                          asInt: '2',
                        },
                      ],
                    },
                  },
                  {
                    name: 'molecule.health.check.latency',
                    description: 'Health check latency.',
                    unit: 'ms',
                    gauge: {
                      dataPoints: [
                        {
                          attributes: [
                            { key: 'molecule.health.check.name', value: { stringValue: 'db' } },
                            {
                              key: 'molecule.health.check.category',
                              value: { stringValue: 'infrastructure' },
                            },
                          ],
                          timeUnixNano: T_NANO,
                          asDouble: 12,
                        },
                        {
                          attributes: [
                            { key: 'molecule.health.check.name', value: { stringValue: 'stripe' } },
                            {
                              key: 'molecule.health.check.category',
                              value: { stringValue: 'external' },
                            },
                          ],
                          timeUnixNano: T_NANO,
                          asDouble: 0,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ])
  })

  it('exports one trace: a health.runAll root span with a child span per check', async () => {
    await runAndFlush()

    const bodies = tracesBodies()
    expect(bodies).toHaveLength(1)
    expect(bodies[0]?.resourceSpans[0]?.resource).toEqual({
      attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }],
    })
    const [root, db, stripe] = sentSpans()
    expect(root).toEqual({
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
      spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
      name: 'health.runAll',
      kind: 1,
      startTimeUnixNano: T_NANO,
      endTimeUnixNano: T_NANO,
      attributes: [
        { key: 'molecule.health.status', value: { stringValue: 'down' } },
        { key: 'molecule.health.check.count', value: { intValue: '2' } },
      ],
      status: { code: 2 },
    })
    expect(db).toEqual({
      traceId: root?.traceId,
      spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
      parentSpanId: root?.spanId,
      name: 'health.check db',
      kind: 1,
      startTimeUnixNano: T_NANO,
      endTimeUnixNano: T_NANO,
      attributes: [
        { key: 'molecule.health.check.name', value: { stringValue: 'db' } },
        { key: 'molecule.health.check.category', value: { stringValue: 'infrastructure' } },
        { key: 'molecule.health.check.status', value: { stringValue: 'operational' } },
        { key: 'molecule.health.check.latency_ms', value: { intValue: '12' } },
      ],
    })
    expect(stripe).toMatchObject({
      traceId: root?.traceId,
      parentSpanId: root?.spanId,
      name: 'health.check stripe',
      status: { code: 2, message: 'refused' },
    })
    expect(stripe?.attributes).toContainEqual({
      key: 'molecule.health.check.message',
      value: { stringValue: 'refused' },
    })
    expect(new Set([root?.spanId, db?.spanId, stripe?.spanId]).size).toBe(3)
  })

  it('leaves the span status unset for operational and degraded checks', async () => {
    const provider = make()
    provider.register(makeCheck('cache', 'infrastructure', { status: 'degraded', message: 'slow' }))

    await provider.runAll()
    await provider.flush()

    const [root, cache] = sentSpans()
    expect(root).toMatchObject({ name: 'health.runAll' })
    expect(cache).toMatchObject({ name: 'health.check cache' })
    expect(root).not.toHaveProperty('status')
    expect(cache).not.toHaveProperty('status')
  })

  it('draws each child span from the start and end time of its own check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
    const provider = make()
    provider.register({
      name: 'slow',
      category: 'custom',
      check: async () => {
        vi.setSystemTime(T + 40)
        return { status: 'operational' }
      },
    })

    await provider.runAll()
    await provider.flush()

    const [root, slow] = sentSpans()
    expect(slow?.startTimeUnixNano).toBe(T_NANO)
    expect(slow?.endTimeUnixNano).toBe(toUnixNano(T + 40))
    expect(root?.endTimeUnixNano).toBe(toUnixNano(T + 40))
    expect(slow?.attributes).toContainEqual({
      key: 'molecule.health.check.latency_ms',
      value: { intValue: '40' },
    })
  })

  it('starts a new trace for every run', async () => {
    const provider = make()

    await provider.runAll()
    await provider.runAll()
    await provider.flush()

    const roots = sentSpans().filter(({ name }) => name === 'health.runAll')
    expect(roots).toHaveLength(2)
    expect(new Set(roots.map(({ traceId }) => traceId)).size).toBe(2)
  })

  it('sends the resource attributes and service name from the environment and options', async () => {
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'deployment.environment=prod,service.namespace=shop')
    const provider = make({
      serviceName: 'billing-api',
      resourceAttributes: { 'service.version': '2.0.0' },
    })

    await provider.runAll()
    await provider.flush()

    const expected = [
      { key: 'service.name', value: { stringValue: 'billing-api' } },
      { key: 'deployment.environment', value: { stringValue: 'prod' } },
      { key: 'service.namespace', value: { stringValue: 'shop' } },
      { key: 'service.version', value: { stringValue: '2.0.0' } },
    ]
    expect(metricsBodies()[0]?.resourceMetrics[0]?.resource.attributes).toEqual(expected)
    expect(tracesBodies()[0]?.resourceSpans[0]?.resource.attributes).toEqual(expected)
  })

  it('sends OTEL_EXPORTER_OTLP_HEADERS (percent-decoded) and the headers option to the endpoint', async () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'https://otlp.example.com/otlp/')
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'Authorization=Bearer%20abc,x-env=1')
    const provider = make({ headers: { 'x-option': '2' } })

    await provider.runAll()
    await provider.flush()

    expect(mockFetch.mock.calls.map(([input]) => String(input))).toEqual([
      'https://otlp.example.com/otlp/v1/metrics',
      'https://otlp.example.com/otlp/v1/traces',
    ])
    const { headers } = capturedRequest(0)
    expect(headers.get('authorization')).toBe('Bearer abc')
    expect(headers.get('x-env')).toBe('1')
    expect(headers.get('x-option')).toBe('2')
    expect(headers.get('content-type')).toBe('application/json')
  })

  it('records only traces with metrics: false, and only metrics with traces: false', async () => {
    const tracesOnly = make({ metrics: false })
    await tracesOnly.runAll()
    await tracesOnly.flush()
    expect(mockFetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/v1/traces',
    ])

    mockFetch.mockClear()
    const metricsOnly = make({ traces: false })
    await metricsOnly.runAll()
    await metricsOnly.flush()
    expect(mockFetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/v1/metrics',
    ])
  })

  it('records nothing and arms no timer with both signals off', async () => {
    vi.useFakeTimers(FAKE_TIMERS)
    const provider = make({ metrics: false, traces: false, flushIntervalMs: 5000 })

    await provider.runAll()
    await provider.flush()

    expect(vi.getTimerCount()).toBe(0)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('buffering and the flush timer', () => {
  it('reads no environment and starts no timer when created', () => {
    vi.useFakeTimers(FAKE_TIMERS)
    vi.stubEnv('OTEL_SERVICE_NAME', undefined)
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'not a url')

    expect(() => make({ flushIntervalMs: 5000 })).not.toThrow()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('exports nothing until the flush interval passes, then everything buffered', async () => {
    vi.useFakeTimers(FAKE_TIMERS)
    const provider = make({ flushIntervalMs: 5000 })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()
    await provider.runAll()
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(4999)
    expect(mockFetch).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await until(() => mockFetch.mock.calls.length === 2)
    expect(sentDataPoints()).toHaveLength(6)
    expect(sentSpans()).toHaveLength(4)
    await until(() => vi.getTimerCount() === 0)
  })

  it('unrefs the flush timer so buffered telemetry never keeps the process alive', async () => {
    vi.useFakeTimers(FAKE_TIMERS)
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const provider = make({ flushIntervalMs: 5000 })

    await provider.runAll()

    const index = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 5000)
    expect(index).toBeGreaterThanOrEqual(0)
    const timer = setTimeoutSpy.mock.results[index]?.value
    expect(timer?.hasRef()).toBe(false)
  })

  it('sends a full batch at once, without waiting for the timer', async () => {
    const provider = make({ maxBatchSize: 3, flushIntervalMs: 60_000 })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()

    await until(() => mockFetch.mock.calls.length === 2)
    expect(sentDataPoints()).toHaveLength(3)
    expect(sentSpans()).toHaveLength(2)
  })

  it('splits what is buffered into requests of at most maxBatchSize items', async () => {
    const provider = make({ maxBatchSize: 4, traces: false })
    provider.register(makeCheck('a', 'custom', { status: 'operational' }))
    provider.register(makeCheck('b', 'custom', { status: 'operational' }))

    await provider.runAll()
    await provider.flush()

    expect(
      metricsBodies().map((body) => body.resourceMetrics[0]?.scopeMetrics[0]?.metrics.length),
    ).toEqual([3, 1])
    expect(sentDataPoints()).toHaveLength(5)
  })

  it('runs one flush at a time and never sends the same item twice', async () => {
    const pending = deferred<Response>()
    mockFetch.mockImplementationOnce(() => pending.promise)
    const provider = make()

    await provider.runAll()
    const first = provider.flush()
    const second = provider.flush()
    await until(() => mockFetch.mock.calls.length === 2)
    pending.resolve(accepted())
    await Promise.all([first, second])

    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('never makes runAll() wait for the endpoint', async () => {
    const pending = deferred<Response>()
    mockFetch.mockImplementationOnce(() => pending.promise)
    const provider = make({ maxBatchSize: 1 })

    await expect(provider.runAll()).resolves.toMatchObject({ status: 'operational' })
    await until(() => mockFetch.mock.calls.length > 0)

    pending.resolve(accepted())
    await provider.flush()
  })

  it('reads the environment on each export, so a value set after creation is used', async () => {
    vi.stubEnv('OTEL_SERVICE_NAME', undefined)
    const provider = make()
    await provider.runAll()

    vi.stubEnv('OTEL_SERVICE_NAME', 'resolved-by-secrets')
    await provider.flush()

    expect(metricsBodies()[0]?.resourceMetrics[0]?.resource.attributes[0]).toEqual({
      key: 'service.name',
      value: { stringValue: 'resolved-by-secrets' },
    })
  })
})

describe('failed exports', () => {
  it('rejects flush() with the OpenTelemetryApiError and drops a refused (400) batch', async () => {
    mockFetch.mockResolvedValueOnce(failed(400, '{"code":3,"message":"bad metric"}'))
    const provider = make()
    await provider.runAll()

    const error = await provider.flush().catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(OpenTelemetryApiError)
    expect(error).toMatchObject({ status: 400, retryable: false })
    expect(sentSpans()).toHaveLength(1)
    mockFetch.mockClear()
    await provider.flush()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('keeps a batch after a network error and sends it again unchanged', async () => {
    mockFetch.mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }),
    )
    const provider = make()
    await provider.runAll()

    await expect(provider.flush()).rejects.toThrow('fetch failed')
    await provider.flush()

    const bodies = metricsBodies()
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toEqual(bodies[0])
    expect(tracesBodies()).toHaveLength(1)
    expect(logger.warn).toHaveBeenCalledWith(
      'OpenTelemetry export failed: fetch failed (ECONNREFUSED)',
    )
  })

  it.each([408, 429, 502, 503, 504])(
    'keeps a batch the endpoint answered %s and retries it',
    async (status) => {
      mockFetch.mockResolvedValueOnce(failed(status))
      const provider = make({ traces: false })
      await provider.runAll()

      await expect(provider.flush()).rejects.toMatchObject({ status, retryable: true })
      await provider.flush()

      expect(metricsBodies()).toHaveLength(2)
    },
  )

  it('keeps telemetry while OTEL_SERVICE_NAME is missing and sends it once it is set', async () => {
    vi.stubEnv('OTEL_SERVICE_NAME', undefined)
    const provider = make()
    await provider.runAll()

    await expect(provider.flush()).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportMetrics',
      error: { name: 'OpenTelemetryConfigMissing' },
    })

    vi.stubEnv('OTEL_SERVICE_NAME', 'checkout-api')
    await provider.flush()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('never lets an endpoint refusing one signal hold back the other', async () => {
    mockFetch.mockImplementation(async (input) =>
      String(input).endsWith('/v1/traces') ? failed(404) : accepted(),
    )
    const provider = make()
    await provider.runAll()

    await expect(provider.flush()).rejects.toMatchObject({ status: 404 })

    expect(metricsBodies()).toHaveLength(1)
  })

  it('warns on the first failure in a row, logs repeats at debug, and reports recovery at info', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    const provider = make({ traces: false })
    await provider.runAll()

    await expect(provider.flush()).rejects.toThrow()
    await expect(provider.flush()).rejects.toThrow()
    await expect(provider.flush()).rejects.toThrow()
    mockFetch.mockImplementation(async () => accepted())
    await provider.flush()

    const line = 'OpenTelemetry export failed: fetch failed'
    expect(logger.warn.mock.calls).toEqual([[line]])
    expect(logger.debug.mock.calls.filter(([text]) => text === line)).toHaveLength(2)
    expect(logger.info).toHaveBeenCalledWith('OpenTelemetry export recovered')
  })

  it('tracks each failed export as bond-failure telemetry', async () => {
    mockFetch.mockResolvedValueOnce(failed(401)).mockResolvedValueOnce(failed(503))
    const provider = make()
    await provider.runAll()

    await expect(provider.flush()).rejects.toThrow()

    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportMetrics',
      error: { name: 'OpenTelemetryHttp401' },
    })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportTraces',
      error: { name: 'OpenTelemetryHttp503' },
    })
  })
})

describe('retry backoff', () => {
  /**
   * Starts a provider whose flush timer is armed with one run's telemetry.
   * @returns The provider.
   */
  const armed = async (): Promise<OpenTelemetryMonitoringProvider> => {
    vi.useFakeTimers(FAKE_TIMERS)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const provider = make({ flushIntervalMs: 5000, traces: false })
    await provider.runAll()
    return provider
  }

  it('retries with exponential backoff while the endpoint keeps failing', async () => {
    mockFetch.mockImplementation(async () => failed(503))
    await armed()

    await vi.advanceTimersByTimeAsync(5000)
    await until(() => mockFetch.mock.calls.length === 1 && vi.getTimerCount() === 1)

    // 1st failure: between 5 s and 10 s (jitter 0.5 → 7.5 s).
    await vi.advanceTimersByTimeAsync(7499)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => mockFetch.mock.calls.length === 2 && vi.getTimerCount() === 1)

    // 2nd failure: between 10 s and 20 s (→ 15 s).
    mockFetch.mockImplementation(async () => accepted())
    await vi.advanceTimersByTimeAsync(14999)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => mockFetch.mock.calls.length === 3 && vi.getTimerCount() === 0)

    const bodies = metricsBodies()
    expect(bodies[2]).toEqual(bodies[0])
    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args.error)).toEqual([
      { name: 'OpenTelemetryHttp503' },
      { name: 'OpenTelemetryHttp503' },
    ])
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith('OpenTelemetry export recovered')
  })

  it.each([
    [0, 30_000],
    [0.5, 45_000],
  ])('caps the backoff at 60 s (jitter %s waits %i ms)', async (jitter, waitMs) => {
    mockFetch.mockImplementation(async () => failed(503))
    const provider = await armed()
    vi.mocked(Math.random).mockReturnValue(jitter)

    // Six failures in a row: uncapped, the next wait would be 5 s * 2^6 = 320 s.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(provider.flush()).rejects.toMatchObject({ status: 503 })
    }
    mockFetch.mockClear()

    await vi.advanceTimersByTimeAsync(waitMs - 1)
    expect(mockFetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await until(() => mockFetch.mock.calls.length === 1)
  })

  it('waits at least as long as Retry-After asks (up to 60 s)', async () => {
    mockFetch.mockImplementation(async () => failed(503, '', { 'Retry-After': '30' }))
    await armed()

    await vi.advanceTimersByTimeAsync(5000)
    await until(() => mockFetch.mock.calls.length === 1 && vi.getTimerCount() === 1)

    await vi.advanceTimersByTimeAsync(29_999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => mockFetch.mock.calls.length === 2)
  })

  it('caps a long Retry-After at 60 s', async () => {
    mockFetch.mockImplementation(async () => failed(429, '', { 'Retry-After': '3600' }))
    await armed()

    await vi.advanceTimersByTimeAsync(5000)
    await until(() => mockFetch.mock.calls.length === 1 && vi.getTimerCount() === 1)

    await vi.advanceTimersByTimeAsync(59_999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => mockFetch.mock.calls.length === 2)
  })

  it('leaves a full batch to the backoff timer while the endpoint is failing', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    vi.useFakeTimers(FAKE_TIMERS)
    const provider = make({ maxBatchSize: 3, traces: false, flushIntervalMs: 5000 })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()
    await until(() => mockFetch.mock.calls.length === 1 && vi.getTimerCount() === 1)
    await provider.runAll()
    await provider.runAll()

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('still sends full batches after a failure when the timer is off (flushIntervalMs: 0)', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const provider = make({ maxBatchSize: 3, traces: false, flushIntervalMs: 0 })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()
    await until(() => logger.warn.mock.calls.length === 1)
    await provider.runAll()

    // The failed attempt, then two batches of three: the retried first run and the second run.
    await until(() => mockFetch.mock.calls.length === 3)
    expect(sentDataPoints()).toHaveLength(9)
    expect(logger.info).toHaveBeenCalledWith('OpenTelemetry export recovered')
  })
})

describe('queue limit', () => {
  it('drops the oldest items past maxQueueSize while the endpoint is down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    const provider = make({
      maxBatchSize: 2,
      maxQueueSize: 4,
      traces: false,
      flushIntervalMs: 60_000,
    })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()
    await until(() => logger.warn.mock.calls.length === 1)
    vi.setSystemTime(T + 1000)
    await provider.runAll()
    vi.setSystemTime(T + 2000)
    await provider.runAll()

    expect(logger.debug).toHaveBeenCalledWith(
      'OpenTelemetry buffer is full: dropped the 2 oldest metric data points',
    )
    expect(logger.debug).toHaveBeenCalledWith(
      'OpenTelemetry buffer is full: dropped the 3 oldest metric data points',
    )
    mockFetch.mockReset()
    mockFetch.mockImplementation(async () => accepted())
    await provider.flush()

    expect(metricsBodies()).toHaveLength(2)
    expect(sentDataPoints().map(({ timeUnixNano }) => timeUnixNano)).toEqual([
      toUnixNano(T + 1000),
      toUnixNano(T + 2000),
      toUnixNano(T + 2000),
      toUnixNano(T + 2000),
    ])
  })

  it('caps a retried batch plus what arrived during the attempt at maxQueueSize', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
    const pending = deferred<Response>()
    mockFetch.mockImplementationOnce(() => pending.promise)
    const provider = make({
      maxBatchSize: 3,
      maxQueueSize: 3,
      traces: false,
      flushIntervalMs: 60_000,
    })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()
    await until(() => mockFetch.mock.calls.length === 1)
    vi.setSystemTime(T + 1000)
    await provider.runAll()
    pending.reject(new TypeError('fetch failed'))
    await until(() => logger.warn.mock.calls.length === 1)

    expect(logger.debug).toHaveBeenCalledWith(
      'OpenTelemetry buffer is full: dropped the 3 oldest metric data points',
    )
    mockFetch.mockClear()
    await provider.flush()
    expect(sentDataPoints().map(({ timeUnixNano }) => timeUnixNano)).toEqual([
      toUnixNano(T + 1000),
      toUnixNano(T + 1000),
      toUnixNano(T + 1000),
    ])
  })

  it('raises a maxQueueSize below maxBatchSize to maxBatchSize', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const provider = make({ maxBatchSize: 3, maxQueueSize: 1, traces: false })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))
    await provider.runAll()
    await until(() => logger.warn.mock.calls.length === 1)

    await provider.flush()

    expect(metricsBodies()).toHaveLength(2)
    expect(sentDataPoints()).toHaveLength(6)
  })
})

describe('partial success', () => {
  it('warns when the endpoint rejects some items, and logs the same note again at debug', async () => {
    mockFetch.mockImplementation(async (input) =>
      String(input).endsWith('/v1/metrics')
        ? accepted({ partialSuccess: { rejectedDataPoints: '1', errorMessage: 'bad unit' } })
        : accepted(),
    )
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()
    await provider.flush()
    await provider.runAll()
    await provider.flush()

    const line = 'OpenTelemetry endpoint rejected 1 of 3 metric data points: bad unit'
    expect(logger.warn.mock.calls).toEqual([[line]])
    expect(logger.debug).toHaveBeenCalledWith(line)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'monitoring-opentelemetry',
      operation: 'exportMetrics',
      error: { name: 'OpenTelemetryPartialSuccess' },
    })
  })

  it('warns again after a clean export, and reports a warning with no rejections', async () => {
    const provider = make({ metrics: false })
    mockFetch
      .mockResolvedValueOnce(accepted({ partialSuccess: { errorMessage: 'deprecated field' } }))
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(accepted({ partialSuccess: { errorMessage: 'deprecated field' } }))

    for (let round = 0; round < 3; round += 1) {
      await provider.runAll()
      await provider.flush()
    }

    const line = 'OpenTelemetry endpoint accepted 1 spans with a warning: deprecated field'
    expect(logger.warn.mock.calls).toEqual([[line], [line]])
  })
})

describe('flush() and shutdown()', () => {
  it('flush() resolves with nothing buffered and sends nothing', async () => {
    const provider = make()

    await expect(provider.flush()).resolves.toBeUndefined()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('shutdown() sends what is buffered, then records nothing more', async () => {
    const provider = make({ flushIntervalMs: 5000 })
    provider.register(makeCheck('db', 'infrastructure', { status: 'down' }))
    await provider.runAll()

    await provider.shutdown()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    await expect(provider.runAll()).resolves.toMatchObject({ status: 'down' })
    await provider.flush()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('shutdown() never rejects when the last export fails, and logs it', async () => {
    mockFetch.mockImplementation(async () => failed(401, '{"message":"bad token"}'))
    const provider = make()
    await provider.runAll()

    await expect(provider.shutdown()).resolves.toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith(
      'OpenTelemetry export failed: OpenTelemetry OTLP error 401: bad token',
    )
    expect(vi.mocked(trackBondFailure).mock.calls.map(([args]) => args)).toEqual([
      {
        bond: 'monitoring-opentelemetry',
        operation: 'exportMetrics',
        error: { name: 'OpenTelemetryHttp401' },
      },
      {
        bond: 'monitoring-opentelemetry',
        operation: 'exportTraces',
        error: { name: 'OpenTelemetryHttp401' },
      },
    ])
  })

  it('shutdown() returns the same promise every time', () => {
    const provider = make()

    expect(provider.shutdown()).toBe(provider.shutdown())
  })

  it('shutdown() stops the flush timer', async () => {
    vi.useFakeTimers(FAKE_TIMERS)
    const provider = make({ flushIntervalMs: 5000 })
    await provider.runAll()
    expect(vi.getTimerCount()).toBe(1)

    await provider.shutdown()

    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('shutdown() arms no retry timer after a failed last export', async () => {
    vi.useFakeTimers(FAKE_TIMERS)
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    const provider = make({ flushIntervalMs: 5000 })
    await provider.runAll()

    await provider.shutdown()

    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('option validation', () => {
  it.each([
    [
      { maxBatchSize: Number.NaN },
      'maxBatchSize must be a whole number of at least 1; got NaN. Leave it out for the default (512).',
    ],
    [{ maxBatchSize: 0 }, 'maxBatchSize must be a whole number of at least 1; got 0.'],
    [{ maxBatchSize: 2.5 }, 'maxBatchSize must be a whole number of at least 1; got 2.5.'],
    [
      { maxQueueSize: -1 },
      'maxQueueSize must be a whole number of at least 1; got -1. Leave it out for the default (2048).',
    ],
    [
      { flushIntervalMs: Number.POSITIVE_INFINITY },
      'flushIntervalMs must be a number from 0 to 2147483647; got Infinity. Leave it out for the default (5000).',
    ],
    [{ flushIntervalMs: -1 }, 'flushIntervalMs must be a number from 0 to 2147483647; got -1.'],
    [
      { checkTimeoutMs: 0 },
      'checkTimeoutMs must be a number from 1 to 2147483647; got 0. Leave it out for the default (10000).',
    ],
    [
      { checkTimeoutMs: 2 ** 31 },
      'checkTimeoutMs must be a number from 1 to 2147483647; got 2147483648.',
    ],
  ] satisfies Array<[OpenTelemetryMonitoringOptions, string]>)(
    'throws a RangeError naming the option for %o',
    (options, message) => {
      const error = (() => {
        try {
          createProvider(options)
        } catch (thrown) {
          return thrown
        }
        return undefined
      })()

      expect(error).toBeInstanceOf(RangeError)
      expect(String(error)).toContain(`createProvider(): ${message}`)
    },
  )

  it('throws a RangeError for an unusable exportTimeoutMs', () => {
    expect(() => createProvider({ exportTimeoutMs: Number.NaN })).toThrow(
      /^exportTimeoutMs must be a number of milliseconds from 1 to 2147483647; got NaN/,
    )
  })

  it('throws a TypeError for an unusable endpoint option', () => {
    expect(() => createProvider({ endpoint: 'localhost:4318' })).toThrow(
      /^The endpoint option must be an http\(s\) URL/,
    )
    expect(() => createProvider({ endpoint: 'http://c:4318/v1/traces' })).toThrow(
      /^The endpoint option is the OTLP\/HTTP base URL: remove the trailing \/v1\/traces/,
    )
  })

  it('accepts every option at its edge', () => {
    expect(() =>
      make({
        checkTimeoutMs: 1.5,
        flushIntervalMs: 0,
        maxBatchSize: 1,
        maxQueueSize: 1,
        exportTimeoutMs: 2147483647,
        endpoint: 'https://otlp.example.com',
      }),
    ).not.toThrow()
  })
})
