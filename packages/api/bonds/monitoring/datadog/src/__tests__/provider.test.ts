/**
 * Tests for the Datadog monitoring provider: the MonitoringProvider contract
 * (same behavior as the default provider) and the buffered export to
 * Datadog. `fetch` is stubbed and `setTimeout` / `Date` are faked: no
 * network calls, no real waiting.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import { bond, unbond } from '@molecule/api-bond'
import type { CheckResult, HealthCheck } from '@molecule/api-monitoring'

import {
  createProvider,
  DATADOG_DEFAULT_METRIC_PREFIX,
  DATADOG_STATUS_VALUES,
} from '../provider.js'
import { DatadogApiError } from '../transport.js'
import type {
  DatadogEvent,
  DatadogMetricSeries,
  DatadogMonitoringOptions,
  DatadogMonitoringProvider,
  DatadogSeriesPayload,
} from '../types.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const mockLogger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

const NOW = new Date('2026-12-17T12:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)

/**
 * Builds a HealthCheck stub resolving to `result`.
 * @param name - Check name.
 * @param category - Check category.
 * @param result - The result every call resolves to.
 * @returns The check.
 */
const makeCheck = (name: string, category: string, result: CheckResult): HealthCheck => ({
  name,
  category,
  check: vi.fn<() => Promise<CheckResult>>().mockResolvedValue(result),
})

/**
 * Builds a JSON `Response` the way Datadog answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/** Makes every fetch answer 202 `{ errors: [] }` (a fresh Response per call). */
const acceptAll = (): void => {
  mockFetch.mockImplementation(async () => jsonResponse(202, { errors: [] }))
}

/**
 * Parsed JSON bodies of the requests sent to one endpoint.
 * @param path - The endpoint path suffix.
 * @returns The bodies, in call order.
 */
const bodiesTo = (path: string): unknown[] =>
  mockFetch.mock.calls
    .filter(([input]) => String(input).endsWith(path))
    .map(([, init]) => JSON.parse(String(init?.body)))

/**
 * Every series sent so far, across requests.
 * @returns The series.
 */
const sentSeries = (): DatadogMetricSeries[] =>
  bodiesTo('/api/v2/series').flatMap((body) => (body as DatadogSeriesPayload).series)

/**
 * Every event sent so far.
 * @returns The events.
 */
const sentEvents = (): DatadogEvent[] => bodiesTo('/api/v1/events') as DatadogEvent[]

/**
 * Lets every pending promise callback run (setImmediate is left real);
 * resolves on the next macrotask.
 */
const settle = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

describe('@molecule/api-monitoring-datadog provider', () => {
  const originalEnv = process.env
  let provider: DatadogMonitoringProvider

  /**
   * Creates a provider for one test.
   * @param options - Provider options.
   * @returns The provider.
   */
  const make = (options?: DatadogMonitoringOptions): DatadogMonitoringProvider => {
    provider = createProvider(options)
    return provider
  }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(NOW)
    vi.stubGlobal('fetch', mockFetch)
    bond('logger', mockLogger)
    process.env = { ...originalEnv }
    process.env.DD_API_KEY = 'test-dd-api-key'
    for (const key of ['DD_SITE', 'DD_BASE_URL', 'DD_ENV', 'DD_SERVICE', 'DD_VERSION']) {
      delete process.env[key]
    }
    acceptAll()
    make()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    unbond('logger')
    process.env = originalEnv
  })

  describe('MonitoringProvider contract', () => {
    it('exposes the full MonitoringProvider interface plus flush and shutdown', () => {
      expect(typeof provider.register).toBe('function')
      expect(typeof provider.deregister).toBe('function')
      expect(typeof provider.runAll).toBe('function')
      expect(typeof provider.getLatest).toBe('function')
      expect(typeof provider.getRegisteredChecks).toBe('function')
      expect(typeof provider.flush).toBe('function')
      expect(typeof provider.shutdown).toBe('function')
    })

    it('registers checks and replaces a duplicate name', () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))
      provider.register(makeCheck('db', 'external', { status: 'degraded' }))
      provider.register(makeCheck('redis', 'infrastructure', { status: 'operational' }))

      expect(provider.getRegisteredChecks()).toEqual(['db', 'redis'])
    })

    it('deregister returns true for a known check and false otherwise', () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

      expect(provider.deregister('db')).toBe(true)
      expect(provider.deregister('db')).toBe(false)
      expect(provider.getRegisteredChecks()).toEqual([])
    })

    it('getLatest is null before runAll and the last snapshot after', async () => {
      expect(provider.getLatest()).toBeNull()
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

      const first = await provider.runAll()
      const second = await provider.runAll()

      expect(provider.getLatest()).toBe(second)
      expect(provider.getLatest()).not.toBe(first)
    })

    it.each([
      [['operational', 'operational'], 'operational'],
      [['operational', 'degraded'], 'degraded'],
      [['operational', 'down'], 'down'],
      [['degraded', 'down', 'operational'], 'down'],
    ] as const)('aggregates %j to %s', async (statuses, expected) => {
      statuses.forEach((status, index) => {
        provider.register(makeCheck(`check-${index}`, 'custom', { status }))
      })

      const health = await provider.runAll()

      expect(health.status).toBe(expected)
    })

    it('reports operational with no checks', async () => {
      const health = await provider.runAll()

      expect(health.status).toBe('operational')
      expect(health.checks).toEqual({})
      expect(new Date(health.timestamp).toISOString()).toBe(health.timestamp)
    })

    it('keys entries by name with category, checkedAt, latency and message', async () => {
      provider.register(
        makeCheck('db', 'infrastructure', { status: 'operational', latencyMs: 5, message: 'OK' }),
      )

      const health = await provider.runAll()

      expect(health.checks['db']).toEqual({
        name: 'db',
        category: 'infrastructure',
        status: 'operational',
        latencyMs: 5,
        message: 'OK',
        checkedAt: NOW.toISOString(),
      })
    })

    it('measures latency for a check that does not report it', async () => {
      provider.register({
        name: 'slow',
        category: 'custom',
        check: async () => {
          vi.setSystemTime(NOW.getTime() + 42)
          return { status: 'operational' }
        },
      })

      const health = await provider.runAll()

      expect(health.checks['slow'].latencyMs).toBe(42)
    })

    it('turns a throwing check into a down entry instead of rejecting', async () => {
      provider.register({
        name: 'throwing',
        category: 'custom',
        check: () => {
          throw new Error('ECONNREFUSED 127.0.0.1:6379')
        },
      })
      provider.register({
        name: 'string-thrower',
        category: 'custom',
        check: () => Promise.reject('plain string failure'),
      })
      provider.register(makeCheck('healthy', 'custom', { status: 'operational' }))

      const health = await provider.runAll()

      expect(health.status).toBe('down')
      expect(health.checks['throwing']).toMatchObject({
        status: 'down',
        message: 'ECONNREFUSED 127.0.0.1:6379',
      })
      expect(health.checks['string-thrower']).toMatchObject({
        status: 'down',
        message: 'plain string failure',
      })
      expect(health.checks['healthy'].status).toBe('operational')
    })

    it('marks a check that exceeds checkTimeoutMs as down with the timeout message', async () => {
      make({ checkTimeoutMs: 500 })
      provider.register({ name: 'hang', category: 'external', check: () => new Promise(() => {}) })

      const pending = provider.runAll()
      await vi.advanceTimersByTimeAsync(500)
      const health = await pending

      expect(health.checks['hang']).toMatchObject({
        status: 'down',
        message: 'Check timed out after 500ms.',
      })
    })

    it('uses a 10000ms check timeout by default', async () => {
      provider.register({ name: 'hang', category: 'external', check: () => new Promise(() => {}) })

      const pending = provider.runAll()
      await vi.advanceTimersByTimeAsync(9999)
      let settled = false
      void pending.then(() => {
        settled = true
      })
      await settle()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const health = await pending

      expect(health.checks['hang'].message).toBe('Check timed out after 10000ms.')
    })
  })

  describe('logging (only on status TRANSITION)', () => {
    it('warns once for a check that stays down, then logs at debug', async () => {
      provider.register(makeCheck('flaky', 'external', { status: 'down', message: 'ECONNREFUSED' }))

      await provider.runAll()
      await provider.runAll()
      await provider.runAll()

      const checkWarns = mockLogger.warn.mock.calls.filter(([msg]) =>
        String(msg).includes("'flaky'"),
      )
      expect(checkWarns).toEqual([["Health check 'flaky' is down: ECONNREFUSED"]])
      expect(
        mockLogger.debug.mock.calls.filter(([msg]) => String(msg).includes("'flaky'")),
      ).toHaveLength(2)
    })

    it('re-warns when severity worsens and logs recovery at info', async () => {
      const check = makeCheck('db', 'infrastructure', { status: 'degraded' })
      provider.register(check)
      await provider.runAll()
      vi.mocked(check.check).mockResolvedValue({ status: 'down' })
      await provider.runAll()
      vi.mocked(check.check).mockResolvedValue({ status: 'operational' })
      await provider.runAll()

      expect(mockLogger.warn).toHaveBeenCalledWith("Health check 'db' is degraded: no details")
      expect(mockLogger.warn).toHaveBeenCalledWith("Health check 'db' is down: no details")
      expect(mockLogger.info).toHaveBeenCalledWith(
        "Health check 'db' recovered (was down, now operational)",
      )
    })

    it('logs nothing per check for a check that is always operational', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

      await provider.runAll()
      await provider.runAll()

      expect(mockLogger.warn).not.toHaveBeenCalled()
      expect(mockLogger.info).not.toHaveBeenCalled()
      expect(
        mockLogger.debug.mock.calls.filter(([msg]) => String(msg).includes("'db'")),
      ).toHaveLength(0)
    })
  })

  describe('metric series', () => {
    it('sends the overall status and per-check status and latency gauges on flush()', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational', latencyMs: 5 }))
      provider.register(makeCheck('stripe', 'external', { status: 'degraded', latencyMs: 900 }))

      await provider.runAll()
      expect(mockFetch).not.toHaveBeenCalled()
      await provider.flush()

      const seriesRequests = bodiesTo('/api/v2/series')
      expect(seriesRequests).toHaveLength(1)
      expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://api.datadoghq.com/api/v2/series')
      expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).get('DD-API-KEY')).toBe(
        'test-dd-api-key',
      )
      expect(sentSeries()).toEqual([
        {
          metric: 'molecule.health.status',
          type: 3,
          points: [{ timestamp: NOW_SECONDS, value: 1 }],
          tags: [],
        },
        {
          metric: 'molecule.health.check.status',
          type: 3,
          points: [{ timestamp: NOW_SECONDS, value: 0 }],
          tags: ['check_name:db', 'check_category:infrastructure'],
        },
        {
          metric: 'molecule.health.check.latency',
          type: 3,
          points: [{ timestamp: NOW_SECONDS, value: 5 }],
          tags: ['check_name:db', 'check_category:infrastructure'],
          unit: 'millisecond',
        },
        {
          metric: 'molecule.health.check.status',
          type: 3,
          points: [{ timestamp: NOW_SECONDS, value: 1 }],
          tags: ['check_name:stripe', 'check_category:external'],
        },
        {
          metric: 'molecule.health.check.latency',
          type: 3,
          points: [{ timestamp: NOW_SECONDS, value: 900 }],
          tags: ['check_name:stripe', 'check_category:external'],
          unit: 'millisecond',
        },
      ])
    })

    it('maps statuses to Datadog service check values', () => {
      expect(DATADOG_STATUS_VALUES).toEqual({ operational: 0, degraded: 1, down: 2 })
      expect(DATADOG_DEFAULT_METRIC_PREFIX).toBe('molecule.health')
    })

    it('tags every series with env, service and version from DD_ENV, DD_SERVICE, DD_VERSION', async () => {
      // Set AFTER createProvider(): the env is read on each runAll().
      process.env.DD_ENV = 'production'
      process.env.DD_SERVICE = 'acme-api'
      process.env.DD_VERSION = '1.4.2'
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

      await provider.runAll()
      await provider.flush()

      const [overall, checkStatus] = sentSeries()
      expect(overall?.tags).toEqual(['env:production', 'service:acme-api', 'version:1.4.2'])
      expect(checkStatus?.tags).toEqual([
        'env:production',
        'service:acme-api',
        'version:1.4.2',
        'check_name:db',
        'check_category:infrastructure',
      ])
    })

    it('lets options override the env tags and adds extra tags', async () => {
      process.env.DD_ENV = 'production'
      process.env.DD_SERVICE = 'from-env'
      make({ env: 'staging', service: 'acme-api', version: '2.0.0', tags: [' team:payments '] })

      await provider.runAll()
      await provider.flush()

      expect(sentSeries()[0]?.tags).toEqual([
        'env:staging',
        'service:acme-api',
        'version:2.0.0',
        'team:payments',
      ])
    })

    it('leaves out a tag whose value is blank', async () => {
      process.env.DD_ENV = '   '
      process.env.DD_SERVICE = 'acme-api'

      await provider.runAll()
      await provider.flush()

      expect(sentSeries()[0]?.tags).toEqual(['service:acme-api'])
    })

    it('uses a custom metricPrefix', async () => {
      make({ metricPrefix: 'acme.uptime' })
      provider.register(makeCheck('db', 'infrastructure', { status: 'down' }))

      await provider.runAll()
      await provider.flush()

      expect(sentSeries().map((series) => series.metric)).toEqual([
        'acme.uptime.status',
        'acme.uptime.check.status',
        'acme.uptime.check.latency',
      ])
      expect(sentEvents()[0]?.aggregation_key).toBe('acme.uptime.check:db')
    })

    it('honors DD_SITE and DD_BASE_URL at flush time', async () => {
      await provider.runAll()
      process.env.DD_SITE = 'datadoghq.eu'
      await provider.flush()
      await provider.runAll()
      process.env.DD_BASE_URL = 'https://dd-proxy.example.com/'
      await provider.flush()

      expect(mockFetch.mock.calls.map(([input]) => String(input))).toEqual([
        'https://api.datadoghq.eu/api/v2/series',
        'https://dd-proxy.example.com/api/v2/series',
      ])
    })

    it('makes no request when nothing is buffered, even without DD_API_KEY', async () => {
      delete process.env.DD_API_KEY

      await expect(provider.flush()).resolves.toBeUndefined()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('background flushing', () => {
    it('flushes in the background after flushIntervalMs (default 10000)', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))
      await provider.runAll()

      await vi.advanceTimersByTimeAsync(9999)
      expect(mockFetch).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await settle()

      expect(sentSeries()).toHaveLength(3)
    })

    it('honors a custom flushIntervalMs and keeps one timer for several runs', async () => {
      make({ flushIntervalMs: 2000 })
      await provider.runAll()
      await provider.runAll()
      expect(vi.getTimerCount()).toBe(1)

      await vi.advanceTimersByTimeAsync(2000)
      await settle()

      expect(bodiesTo('/api/v2/series')).toHaveLength(1)
      expect(sentSeries()).toHaveLength(2)
    })

    it('flushes at once when a run fills maxBatchSize, without waiting for the timer', async () => {
      make({ maxBatchSize: 3 })
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

      await provider.runAll()
      await settle()

      expect(sentSeries()).toHaveLength(3)
    })

    it('splits the buffer into requests of at most maxBatchSize series', async () => {
      make({ maxBatchSize: 2 })
      provider.register(makeCheck('a', 'custom', { status: 'operational' }))
      provider.register(makeCheck('b', 'custom', { status: 'operational' }))

      await provider.runAll()
      await provider.flush()

      expect(
        bodiesTo('/api/v2/series').map((body) => (body as DatadogSeriesPayload).series.length),
      ).toEqual([2, 2, 1])
    })

    it('does not retry on every runAll() during an outage — the timer retries', async () => {
      make({ maxBatchSize: 3, flushIntervalMs: 1000 })
      mockFetch.mockRejectedValue(new TypeError('fetch failed'))
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

      await provider.runAll()
      await settle()
      await provider.runAll()
      await provider.runAll()
      await settle()
      expect(mockFetch).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1000)
      await settle()
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('serializes concurrent flushes so each series is sent once', async () => {
      let release: (() => void) | undefined
      mockFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            release = () => resolve(jsonResponse(202, { errors: [] }))
          }),
      )
      await provider.runAll()

      const first = provider.flush()
      const second = provider.flush()
      await settle()
      release?.()
      await Promise.all([first, second])

      expect(sentSeries()).toHaveLength(1)
    })
  })

  describe('events on status transitions', () => {
    it('posts an error event when a check is down on its first run', async () => {
      process.env.DD_ENV = 'production'
      provider.register(
        makeCheck('db', 'infrastructure', {
          status: 'down',
          message: 'ECONNREFUSED',
          latencyMs: 5,
        }),
      )

      await provider.runAll()
      await provider.flush()

      expect(sentEvents()).toEqual([
        {
          title: "Health check 'db' is down",
          text: 'ECONNREFUSED\nCategory: infrastructure\nLatency: 5 ms',
          alert_type: 'error',
          date_happened: NOW_SECONDS,
          tags: ['env:production', 'check_name:db', 'check_category:infrastructure'],
          aggregation_key: 'molecule.health.check:db',
          priority: 'normal',
        },
      ])
      expect(String(mockFetch.mock.calls.at(-1)?.[0])).toBe(
        'https://api.datadoghq.com/api/v1/events',
      )
    })

    it('sends series before events', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'down' }))

      await provider.runAll()
      await provider.flush()

      expect(mockFetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
        '/api/v2/series',
        '/api/v1/events',
      ])
    })

    it('posts nothing for a check that is operational on its first run or stays the same', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))
      provider.register(makeCheck('cache', 'infrastructure', { status: 'down' }))

      await provider.runAll()
      await provider.runAll()
      await provider.flush()

      expect(sentEvents().map((event) => event.title)).toEqual(["Health check 'cache' is down"])
    })

    it('posts warning on degrade and success on recovery', async () => {
      const check = makeCheck('db', 'infrastructure', { status: 'operational' })
      provider.register(check)
      await provider.runAll()
      vi.mocked(check.check).mockResolvedValue({ status: 'degraded', message: 'slow' })
      await provider.runAll()
      vi.mocked(check.check).mockResolvedValue({ status: 'operational' })
      await provider.runAll()
      await provider.flush()

      const summaries = sentEvents().map((event) => ({
        title: event.title,
        text: event.text,
        alert_type: event.alert_type,
      }))
      expect(summaries).toEqual([
        {
          title: "Health check 'db' is degraded",
          text: 'slow\nCategory: infrastructure\nPrevious status: operational\nLatency: 0 ms',
          alert_type: 'warning',
        },
        {
          title: "Health check 'db' recovered",
          text: 'no details\nCategory: infrastructure\nPrevious status: degraded\nLatency: 0 ms',
          alert_type: 'success',
        },
      ])
    })

    it('posts no events when events: false', async () => {
      make({ events: false })
      provider.register(makeCheck('db', 'infrastructure', { status: 'down' }))

      await provider.runAll()
      await provider.flush()

      expect(sentEvents()).toEqual([])
      expect(sentSeries()).toHaveLength(3)
    })

    it('cuts a long title to 100 characters and the aggregation key to 100', async () => {
      const longName = 'x'.repeat(150)
      provider.register(makeCheck(longName, 'custom', { status: 'down' }))

      await provider.runAll()
      await provider.flush()

      const [event] = sentEvents()
      expect(Array.from(event?.title ?? '')).toHaveLength(100)
      expect(event?.title.endsWith('…')).toBe(true)
      expect(Array.from(event?.aggregation_key ?? '')).toHaveLength(100)
    })
  })

  describe('failure handling', () => {
    it('keeps data buffered while DD_API_KEY is unset; flush() throws the config-missing error', async () => {
      delete process.env.DD_API_KEY
      provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

      const health = await provider.runAll()
      expect(health.status).toBe('operational')

      await expect(provider.flush()).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()

      process.env.DD_API_KEY = 'late-key'
      await provider.flush()

      expect(sentSeries()).toHaveLength(3)
      expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).get('DD-API-KEY')).toBe('late-key')
    })

    it('logs a missing DD_API_KEY at warn once from background flushes, then at debug', async () => {
      delete process.env.DD_API_KEY
      make({ flushIntervalMs: 1000 })

      await provider.runAll()
      await vi.advanceTimersByTimeAsync(1000)
      await settle()
      await vi.advanceTimersByTimeAsync(1000)
      await settle()

      expect(mockLogger.warn).toHaveBeenCalledTimes(1)
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('DD_API_KEY is not set'))
      expect(
        mockLogger.debug.mock.calls.filter(([msg]) => String(msg).includes('DD_API_KEY')),
      ).toHaveLength(1)
    })

    it('keeps a batch Datadog answered 503 for and sends it on the next flush', async () => {
      mockFetch.mockImplementationOnce(async () =>
        jsonResponse(503, { errors: ['Service Unavailable'] }),
      )
      await provider.runAll()

      const error = await provider.flush().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(DatadogApiError)
      expect(error).toMatchObject({ status: 503, retryable: true })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ bond: 'monitoring-datadog', operation: 'submitSeries' }),
      )

      await provider.flush()

      const requests = bodiesTo('/api/v2/series')
      expect(requests).toHaveLength(2)
      expect(requests[1]).toEqual(requests[0])
    })

    it('keeps a batch after a network failure', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
      await provider.runAll()

      await expect(provider.flush()).rejects.toThrow('fetch failed')
      await provider.flush()

      expect(bodiesTo('/api/v2/series')).toHaveLength(2)
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('drops a batch Datadog refused with a non-retryable 4xx', async () => {
      mockFetch.mockImplementationOnce(async () => jsonResponse(400, { errors: ['Bad payload'] }))
      await provider.runAll()

      await expect(provider.flush()).rejects.toMatchObject({ status: 400, retryable: false })
      await provider.flush()

      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('keeps an event after a 5xx and drops one after a 4xx', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'down' }))
      await provider.runAll()
      mockFetch
        .mockImplementationOnce(async () => jsonResponse(202, { errors: [] }))
        .mockImplementationOnce(async () => jsonResponse(500, { errors: ['oops'] }))
      await expect(provider.flush()).rejects.toMatchObject({ status: 500 })
      await provider.flush()
      expect(sentEvents()).toHaveLength(2)

      const other = makeCheck('cache', 'infrastructure', { status: 'down' })
      provider.register(other)
      await provider.runAll()
      mockFetch
        .mockImplementationOnce(async () => jsonResponse(202, { errors: [] }))
        .mockImplementationOnce(async () => jsonResponse(403, { errors: ['Forbidden'] }))
      await expect(provider.flush()).rejects.toMatchObject({ status: 403 })
      const callsAfterDrop = mockFetch.mock.calls.length
      await provider.flush()

      expect(mockFetch.mock.calls.length).toBe(callsAfterDrop)
    })

    it('drops the oldest series beyond maxBufferSize and warns', async () => {
      delete process.env.DD_API_KEY
      make({ maxBufferSize: 4, maxBatchSize: 4 })

      // No checks: one overall-status series per run. Five runs, room for four.
      vi.setSystemTime(NOW.getTime() - 2000)
      await provider.runAll()
      vi.setSystemTime(NOW)
      for (let run = 0; run < 4; run++) await provider.runAll()
      await settle()

      // The fourth run filled a batch; its background flush failed on the
      // missing key and put the batch back, overflowing the buffer. Both
      // problems are logged; only the first one of the outage at warn.
      expect(mockLogger.warn).toHaveBeenCalledTimes(1)
      const logged = [...mockLogger.warn.mock.calls, ...mockLogger.debug.mock.calls].map(
        ([message]) => String(message),
      )
      expect(logged).toContain(
        'Datadog export buffer full: dropped the 1 oldest metric series (maxBufferSize 4).',
      )
      expect(logged.some((message) => message.includes('DD_API_KEY is not set'))).toBe(true)

      process.env.DD_API_KEY = 'test-dd-api-key'
      await provider.flush()
      const timestamps = sentSeries().map((series) => series.points[0]?.timestamp)
      expect(timestamps).toEqual([NOW_SECONDS, NOW_SECONDS, NOW_SECONDS, NOW_SECONDS])
    })

    it('drops points Datadog would refuse for their age after a long outage', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'down' }))
      delete process.env.DD_API_KEY
      await provider.runAll()

      vi.setSystemTime(NOW.getTime() + 56 * 60 * 1000)
      process.env.DD_API_KEY = 'test-dd-api-key'
      await provider.flush()

      // The series are stale (over 55 minutes); the event (18 h limit) still goes.
      expect(sentSeries()).toEqual([])
      expect(sentEvents()).toHaveLength(1)
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'Datadog export: dropped 3 buffered items too old for Datadog.',
      )
    })

    it('warns once when Datadog accepts a payload but lists refused series', async () => {
      mockFetch.mockImplementation(async () =>
        jsonResponse(202, { errors: ['Point timestamp too old'] }),
      )

      await provider.runAll()
      await provider.flush()
      await provider.runAll()
      await provider.flush()

      const message =
        'Datadog accepted the metric series but refused some of them: Point timestamp too old'
      expect(mockLogger.warn).toHaveBeenCalledTimes(1)
      expect(mockLogger.warn).toHaveBeenCalledWith(message)
      expect(mockLogger.debug).toHaveBeenCalledWith(message)
    })

    it('logs recovery at info after a failed background flush succeeds again', async () => {
      make({ flushIntervalMs: 1000 })
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await provider.runAll()
      await vi.advanceTimersByTimeAsync(1000)
      await settle()
      expect(mockLogger.warn).toHaveBeenCalledWith('Datadog export failed: fetch failed')

      await vi.advanceTimersByTimeAsync(1000)
      await settle()

      expect(mockLogger.info).toHaveBeenCalledWith(
        'Datadog export recovered: buffered telemetry was sent.',
      )
      expect(bodiesTo('/api/v2/series')).toHaveLength(2)
    })
  })

  describe('shutdown', () => {
    it('sends what is buffered and leaves no timer behind', async () => {
      await provider.runAll()
      expect(vi.getTimerCount()).toBe(1)

      await provider.shutdown()

      expect(sentSeries()).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('never rejects; a failed final flush is logged', async () => {
      mockFetch.mockRejectedValue(new TypeError('fetch failed'))
      await provider.runAll()

      await expect(provider.shutdown()).resolves.toBeUndefined()
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Datadog final flush on shutdown failed: fetch failed',
      )
      expect(vi.getTimerCount()).toBe(0)
    })

    it('is idempotent and flushes once', async () => {
      await provider.runAll()

      const first = provider.shutdown()
      const second = provider.shutdown()
      expect(second).toBe(first)
      await first

      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('keeps health checks working but records no telemetry after shutdown', async () => {
      provider.register(makeCheck('db', 'infrastructure', { status: 'down' }))
      await provider.shutdown()

      const health = await provider.runAll()
      await provider.flush()

      expect(health.status).toBe('down')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  describe('option validation', () => {
    it.each<[string, DatadogMonitoringOptions]>([
      ['checkTimeoutMs', { checkTimeoutMs: Number.NaN }],
      ['checkTimeoutMs', { checkTimeoutMs: 0 }],
      ['flushIntervalMs', { flushIntervalMs: -1 }],
      ['flushIntervalMs', { flushIntervalMs: 1.5 }],
      ['flushIntervalMs', { flushIntervalMs: 2_147_483_648 }],
      ['requestTimeoutMs', { requestTimeoutMs: Number.POSITIVE_INFINITY }],
      ['maxBatchSize', { maxBatchSize: 0 }],
      ['maxBufferSize', { maxBufferSize: Number.NaN }],
    ])('throws a RangeError naming %s for %j', (name, options) => {
      expect(() => createProvider(options)).toThrow(RangeError)
      expect(() => createProvider(options)).toThrow(`createProvider(): ${name}`)
    })

    it('throws a RangeError when maxBufferSize is smaller than maxBatchSize', () => {
      expect(() => createProvider({ maxBufferSize: 100 })).toThrow(
        'createProvider(): maxBufferSize (100) must be at least maxBatchSize (200).',
      )
      expect(() => createProvider({ maxBufferSize: 100, maxBatchSize: 100 })).not.toThrow()
    })

    it.each(['1abc', 'a..b', 'a.', 'has space', 'a-b', 'a'.repeat(151)])(
      'throws a TypeError for metricPrefix %j',
      (metricPrefix) => {
        expect(() => createProvider({ metricPrefix })).toThrow(TypeError)
        expect(() => createProvider({ metricPrefix })).toThrow('metricPrefix')
      },
    )

    it.each([[['']], [['   ']], [['k:' + 'v'.repeat(199)]]])(
      'throws a TypeError for tags %j',
      (tags) => {
        expect(() => createProvider({ tags })).toThrow(TypeError)
        expect(() => createProvider({ tags })).toThrow('tags')
      },
    )

    it('accepts in-range values', () => {
      expect(() =>
        createProvider({
          checkTimeoutMs: 1,
          flushIntervalMs: 2_147_483_647,
          requestTimeoutMs: 500,
          maxBatchSize: 1,
          maxBufferSize: 1,
          metricPrefix: 'acme_app.health2',
          tags: ['team:core'],
        }),
      ).not.toThrow()
    })

    it('passes requestTimeoutMs to each Datadog request', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
      make({ requestTimeoutMs: 2500 })

      await provider.runAll()
      await provider.flush()

      expect(timeoutSpy).toHaveBeenCalledWith(2500)
      timeoutSpy.mockRestore()
    })
  })
})
