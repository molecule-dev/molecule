/**
 * Tests for the health-check half of the OpenTelemetry provider: it must
 * behave exactly like the default in-process provider (registration, worst
 * status wins, per-check timeout, a throwing check is `'down'`, transition
 * logging), with telemetry export never affecting the result.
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

import { bond, unbond } from '@molecule/api-bond'
import type { CheckResult, HealthCheck } from '@molecule/api-monitoring'

import { createProvider } from '../provider.js'
import type { OpenTelemetryMonitoringOptions, OpenTelemetryMonitoringProvider } from '../types.js'
import type { MockLogger } from './helpers.js'
import { accepted, clearOtelEnv, createMockLogger, mockFetch } from './helpers.js'

/** 2026-12-17T12:00:00.000Z in milliseconds. */
const T = 1797508800000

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

let logger: MockLogger
let created: OpenTelemetryMonitoringProvider[] = []

/**
 * Creates a provider with the timer off (exports run only on `flush()`), shut down after the test.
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
  await Promise.all(created.map((provider) => provider.shutdown()))
  created = []
  unbond('logger')
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('createProvider', () => {
  it('returns a MonitoringProvider with flush() and shutdown()', () => {
    const provider = make()

    for (const method of [
      'register',
      'deregister',
      'runAll',
      'getLatest',
      'getRegisteredChecks',
      'flush',
      'shutdown',
    ] as const) {
      expect(typeof provider[method]).toBe('function')
    }
  })
})

describe('register / deregister / getRegisteredChecks', () => {
  it('lists registered checks in registration order', () => {
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))
    provider.register(makeCheck('stripe', 'external', { status: 'operational' }))

    expect(provider.getRegisteredChecks()).toEqual(['db', 'stripe'])
  })

  it('replaces a check registered under the same name', async () => {
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))
    provider.register(makeCheck('db', 'external', { status: 'degraded' }))

    const health = await provider.runAll()

    expect(provider.getRegisteredChecks()).toEqual(['db'])
    expect(health.checks.db).toMatchObject({ category: 'external', status: 'degraded' })
  })

  it('removes a check and reports whether it existed', () => {
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    expect(provider.deregister('db')).toBe(true)
    expect(provider.deregister('db')).toBe(false)
    expect(provider.getRegisteredChecks()).toEqual([])
  })
})

describe('runAll', () => {
  it('returns operational with no checks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
    const provider = make()

    await expect(provider.runAll()).resolves.toEqual({
      status: 'operational',
      checks: {},
      timestamp: '2026-12-17T12:00:00.000Z',
    })
  })

  it('builds each entry from the check, keeping a self-reported latency', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T)
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational', latencyMs: 12 }))

    const health = await provider.runAll()

    expect(health.checks.db).toEqual({
      name: 'db',
      category: 'infrastructure',
      checkedAt: '2026-12-17T12:00:00.000Z',
      status: 'operational',
      latencyMs: 12,
    })
  })

  it('measures latency for a check that does not report one', async () => {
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

    const health = await provider.runAll()

    expect(health.checks.slow?.latencyMs).toBe(40)
  })

  it.each([
    [['operational', 'operational'], 'operational'],
    [['operational', 'degraded'], 'degraded'],
    [['degraded', 'down', 'operational'], 'down'],
  ] as const)('reports the worst of %j as %s', async (statuses, expected) => {
    const provider = make()
    statuses.forEach((status, index) => {
      provider.register(makeCheck(`check-${index}`, 'custom', { status }))
    })

    await expect(provider.runAll()).resolves.toMatchObject({ status: expected })
  })

  it('runs checks in parallel', async () => {
    const provider = make()
    const started: string[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    for (const name of ['a', 'b']) {
      provider.register({
        name,
        category: 'custom',
        check: async () => {
          started.push(name)
          await gate
          return { status: 'operational' }
        },
      })
    }

    const running = provider.runAll()
    expect(started).toEqual(['a', 'b'])
    release()

    await expect(running).resolves.toMatchObject({ status: 'operational' })
  })

  it("reports a rejecting check as 'down' with its message instead of rejecting", async () => {
    const provider = make()
    provider.register({
      name: 'db',
      category: 'infrastructure',
      check: () => Promise.reject(new Error('connection refused')),
    })
    provider.register(makeCheck('cache', 'infrastructure', { status: 'operational' }))

    const health = await provider.runAll()

    expect(health.status).toBe('down')
    expect(health.checks.db).toMatchObject({ status: 'down', message: 'connection refused' })
    expect(health.checks.cache?.status).toBe('operational')
  })

  it("reports a check that throws synchronously, or throws a non-Error, as 'down'", async () => {
    const provider = make()
    provider.register({
      name: 'sync',
      category: 'custom',
      check: () => {
        throw new Error('boom')
      },
    })
    provider.register({
      name: 'string',
      category: 'custom',
      check: () => Promise.reject('plain string'),
    })

    const health = await provider.runAll()

    expect(health.checks.sync).toMatchObject({ status: 'down', message: 'boom' })
    expect(health.checks.string).toMatchObject({ status: 'down', message: 'plain string' })
  })

  it("reports a check that exceeds checkTimeoutMs as 'down' with the translated message", async () => {
    const provider = make({ checkTimeoutMs: 20 })
    provider.register({
      name: 'hang',
      category: 'external',
      check: () => new Promise<CheckResult>(() => undefined),
    })

    const health = await provider.runAll()

    expect(health.checks.hang).toMatchObject({
      status: 'down',
      message: 'Check timed out after 20ms.',
    })
  })

  it('clears the per-check timer once the check settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const provider = make({ checkTimeoutMs: 10000, metrics: false, traces: false })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()

    expect(vi.getTimerCount()).toBe(0)
  })

  it('never rejects or waits when the export fails', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    const provider = make({ maxBatchSize: 1 })
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await expect(provider.runAll()).resolves.toMatchObject({ status: 'operational' })
  })
})

describe('getLatest', () => {
  it('returns null before the first run, then the latest snapshot', async () => {
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'degraded' }))

    expect(provider.getLatest()).toBeNull()
    const health = await provider.runAll()

    expect(provider.getLatest()).toBe(health)
  })
})

describe('logging', () => {
  it('logs a new down/degraded check at warn, and a repeat at debug', async () => {
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'down', message: 'refused' }))

    await provider.runAll()
    await provider.runAll()

    const line = "Health check 'db' is down: refused"
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith(line)
    expect(logger.debug).toHaveBeenCalledWith(line)
  })

  it("says 'no details' when a failing check has no message", async () => {
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'degraded' }))

    await provider.runAll()

    expect(logger.warn).toHaveBeenCalledWith("Health check 'db' is degraded: no details")
  })

  it('logs a recovery at info, but not a first operational run', async () => {
    const provider = make()
    const check = makeCheck('db', 'infrastructure', { status: 'operational' })
    provider.register(check)

    await provider.runAll()
    expect(logger.info).not.toHaveBeenCalled()

    vi.mocked(check.check).mockResolvedValue({ status: 'down', message: 'refused' })
    await provider.runAll()
    vi.mocked(check.check).mockResolvedValue({ status: 'operational' })
    await provider.runAll()

    expect(logger.info).toHaveBeenCalledWith(
      "Health check 'db' recovered (was down, now operational)",
    )
  })

  it('logs a summary of each run at debug', async () => {
    const provider = make()
    provider.register(makeCheck('db', 'infrastructure', { status: 'operational' }))

    await provider.runAll()

    expect(logger.debug).toHaveBeenCalledWith('Health checks completed: operational (1 checks)')
  })
})
