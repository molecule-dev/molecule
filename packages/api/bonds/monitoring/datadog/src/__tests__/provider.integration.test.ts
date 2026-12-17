/**
 * REAL-lifecycle integration tests — real timers, real `@molecule/api-i18n`,
 * real `@molecule/api-analytics` (no provider bonded, so `trackBondFailure`
 * is its documented no-op). Only `fetch` is stubbed: no network calls.
 *
 * Pins what the unit suite's fake timers cannot: the background flush really
 * fires on its interval, the flush timer never keeps a finished process
 * alive, and `shutdown()` sends what is still buffered.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CheckResult, HealthCheck } from '@molecule/api-monitoring'

import { createProvider } from '../provider.js'
import type { DatadogSeriesPayload } from '../types.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/**
 * A well-behaved check resolving after `delayMs` (real timers, well under 1s).
 * @param name - Check name.
 * @param delayMs - Delay before resolving.
 * @param result - The result.
 * @returns The check.
 */
const slowCheck = (name: string, delayMs: number, result: CheckResult): HealthCheck => ({
  name,
  category: 'custom',
  check: () => new Promise<CheckResult>((resolve) => setTimeout(() => resolve(result), delayMs)),
})

/**
 * Every metric name sent to the series endpoint so far.
 * @returns The metric names, in order.
 */
const sentMetrics = (): string[] =>
  mockFetch.mock.calls
    .filter(([input]) => String(input).endsWith('/api/v2/series'))
    .flatMap(([, init]) => (JSON.parse(String(init?.body)) as DatadogSeriesPayload).series)
    .map((series) => series.metric)

describe('@molecule/api-monitoring-datadog × REAL lifecycle', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    mockFetch.mockImplementation(
      async () =>
        new Response(JSON.stringify({ errors: [] }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    process.env = { ...originalEnv, DD_API_KEY: 'integration-key' }
    for (const key of ['DD_SITE', 'DD_BASE_URL', 'DD_ENV', 'DD_SERVICE', 'DD_VERSION']) {
      delete process.env[key]
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  it('CONSUMER PROPERTY: a background flush really fires on its interval', async () => {
    const provider = createProvider({ flushIntervalMs: 30 })
    provider.register(slowCheck('db-roundtrip', 20, { status: 'operational', latencyMs: 20 }))

    const health = await provider.runAll()
    expect(health.status).toBe('operational')
    expect(mockFetch).not.toHaveBeenCalled()

    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1), { timeout: 1000 })
    expect(sentMetrics()).toEqual([
      'molecule.health.status',
      'molecule.health.check.status',
      'molecule.health.check.latency',
    ])
    await provider.shutdown()
  })

  it('the flush timer is unref’d, so a pending flush never keeps the process alive', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const provider = createProvider({ flushIntervalMs: 60_000 })

    await provider.runAll()

    const flushTimerIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 60_000)
    expect(flushTimerIndex).toBeGreaterThanOrEqual(0)
    const flushTimer = setTimeoutSpy.mock.results[flushTimerIndex]?.value as NodeJS.Timeout
    expect(flushTimer.hasRef()).toBe(false)
    await provider.shutdown()
  })

  it('shutdown() sends what is buffered before the interval elapses', async () => {
    const provider = createProvider({ flushIntervalMs: 60_000 })
    provider.register(slowCheck('cache', 5, { status: 'down', message: 'ECONNREFUSED' }))

    await provider.runAll()
    await provider.shutdown()

    expect(sentMetrics()).toHaveLength(3)
    const eventCalls = mockFetch.mock.calls.filter(([input]) =>
      String(input).endsWith('/api/v1/events'),
    )
    expect(eventCalls).toHaveLength(1)
  })

  it('a hanging check reads differently from a throwing one, with the real i18n fallback', async () => {
    const provider = createProvider({ checkTimeoutMs: 100, events: false })
    provider.register({
      name: 'throwing',
      category: 'custom',
      check: () => {
        throw new Error('ECONNREFUSED 127.0.0.1:6379')
      },
    })
    provider.register({
      name: 'hanging',
      category: 'custom',
      check: () => new Promise<CheckResult>(() => {}),
    })
    provider.register(slowCheck('healthy', 5, { status: 'operational' }))

    const health = await provider.runAll()

    expect(health.status).toBe('down')
    expect(health.checks['healthy'].status).toBe('operational')
    expect(health.checks['throwing'].message).toBe('ECONNREFUSED 127.0.0.1:6379')
    expect(health.checks['hanging'].message).toBe('Check timed out after 100ms.')
    await provider.shutdown()
  })

  it('a Datadog outage never reaches the caller of runAll()', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    const provider = createProvider({ flushIntervalMs: 10, maxBatchSize: 1 })
    provider.register(slowCheck('db', 1, { status: 'operational' }))

    await expect(provider.runAll()).resolves.toMatchObject({ status: 'operational' })
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled(), { timeout: 1000 })
    await expect(provider.runAll()).resolves.toMatchObject({ status: 'operational' })
    await expect(provider.shutdown()).resolves.toBeUndefined()
  })
})
