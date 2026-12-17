import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'

import {
  BOND_TYPE,
  counter,
  gauge,
  getProvider,
  hasProvider,
  histogram,
  renderMetrics,
  requireProvider,
  resetMetrics,
  setProvider,
} from '../index.js'
import type {
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  MetricDefinition,
  MetricsProvider,
} from '../types.js'

interface FakeProvider extends MetricsProvider {
  counter: Mock<(def: MetricDefinition) => CounterMetric>
  gauge: Mock<(def: MetricDefinition) => GaugeMetric>
  histogram: Mock<(def: MetricDefinition) => HistogramMetric>
  render: Mock<() => string>
  reset: Mock<() => void>
  counters: Map<string, CounterMetric>
  gauges: Map<string, GaugeMetric>
  histograms: Map<string, HistogramMetric>
}

/** A provider double: idempotent per name, rejecting invalid names like a real bond. */
const createFakeProvider = (name = 'fake'): FakeProvider => {
  const counters = new Map<string, CounterMetric>()
  const gauges = new Map<string, GaugeMetric>()
  const histograms = new Map<string, HistogramMetric>()
  const register = <M>(store: Map<string, M>, def: MetricDefinition, create: () => M): M => {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(def.name)) throw new Error(`bad name ${def.name}`)
    const existing = store.get(def.name)
    if (existing) return existing
    const metric = create()
    store.set(def.name, metric)
    return metric
  }
  return {
    name,
    contentType: 'text/plain',
    counters,
    gauges,
    histograms,
    counter: vi.fn((def: MetricDefinition) =>
      register(counters, def, () => ({ inc: vi.fn(), get: vi.fn(() => 7), reset: vi.fn() })),
    ),
    gauge: vi.fn((def: MetricDefinition) =>
      register(gauges, def, () => ({
        set: vi.fn(),
        inc: vi.fn(),
        dec: vi.fn(),
        get: vi.fn(() => 3),
        reset: vi.fn(),
      })),
    ),
    histogram: vi.fn((def: MetricDefinition) =>
      register(histograms, def, () => ({
        observe: vi.fn(),
        startTimer: vi.fn(() => () => 0.25),
        get: vi.fn(() => ({ count: 1, sum: 0.25, buckets: { '+Inf': 1 } })),
        reset: vi.fn(),
      })),
    ),
    render: vi.fn(() => `# rendered by ${name}\n`),
    reset: vi.fn(),
  }
}

/** How many times `name` was registered through a provider method. */
const registrations = (method: Mock<(def: MetricDefinition) => unknown>, name: string): number =>
  method.mock.calls.filter(([def]) => def.name === name).length

beforeEach(() => {
  unbond(BOND_TYPE)
})

afterEach(() => {
  unbond(BOND_TYPE)
})

describe('@molecule/api-metrics provider accessors', () => {
  it('uses the "metrics" bond category', () => {
    expect(BOND_TYPE).toBe('metrics')
  })

  it('reports no provider before one is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeUndefined()
  })

  it('requireProvider throws a message naming the fix when nothing is bonded', () => {
    expect(() => requireProvider()).toThrow(/No metrics provider bonded/)
    expect(() => requireProvider()).toThrow(/setProvider\(provider\)/)
    expect(() => requireProvider()).toThrow(/@molecule\/api-metrics-prometheus/)
  })

  it('setProvider bonds the provider for every accessor', () => {
    const provider = createFakeProvider()
    setProvider(provider)

    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
    expect(requireProvider()).toBe(provider)
  })

  it('renderMetrics and resetMetrics delegate to the bonded provider', () => {
    const provider = createFakeProvider()
    setProvider(provider)

    expect(renderMetrics()).toBe('# rendered by fake\n')
    resetMetrics()
    expect(provider.reset).toHaveBeenCalledTimes(1)
  })

  it('renderMetrics and resetMetrics throw without a provider', () => {
    expect(() => renderMetrics()).toThrow(/No metrics provider bonded/)
    expect(() => resetMetrics()).toThrow(/No metrics provider bonded/)
  })
})

describe('@molecule/api-metrics convenience metrics', () => {
  it('counter() delegates every method to the provider counter', () => {
    const provider = createFakeProvider()
    setProvider(provider)

    const requests = counter({ name: 'requests_total', help: 'Requests.', labelNames: ['route'] })
    requests.inc({ route: '/a' }, 2)
    requests.inc()
    expect(requests.get({ route: '/a' })).toBe(7)
    requests.reset()

    const inner = provider.counters.get('requests_total')
    expect(inner?.inc).toHaveBeenNthCalledWith(1, { route: '/a' }, 2)
    expect(inner?.inc).toHaveBeenNthCalledWith(2, undefined, undefined)
    expect(inner?.get).toHaveBeenCalledWith({ route: '/a' })
    expect(inner?.reset).toHaveBeenCalledTimes(1)
    expect(registrations(provider.counter, 'requests_total')).toBe(1)
  })

  it('gauge() delegates every method to the provider gauge', () => {
    const provider = createFakeProvider()
    setProvider(provider)

    const depth = gauge({ name: 'queue_depth', help: 'Depth.', labelNames: ['queue'] })
    depth.set(5, { queue: 'q' })
    depth.inc({ queue: 'q' }, 2)
    depth.dec({ queue: 'q' })
    expect(depth.get({ queue: 'q' })).toBe(3)
    depth.reset()

    const inner = provider.gauges.get('queue_depth')
    expect(inner?.set).toHaveBeenCalledWith(5, { queue: 'q' })
    expect(inner?.inc).toHaveBeenCalledWith({ queue: 'q' }, 2)
    expect(inner?.dec).toHaveBeenCalledWith({ queue: 'q' }, undefined)
    expect(inner?.get).toHaveBeenCalledWith({ queue: 'q' })
    expect(inner?.reset).toHaveBeenCalledTimes(1)
  })

  it('histogram() delegates every method to the provider histogram', () => {
    const provider = createFakeProvider()
    setProvider(provider)

    const latency = histogram({ name: 'latency_seconds', help: 'Latency.', buckets: [0.1, 1] })
    latency.observe(0.3, { route: '/x' })
    const end = latency.startTimer({ route: '/x' })
    expect(end()).toBe(0.25)
    expect(latency.get()).toEqual({ count: 1, sum: 0.25, buckets: { '+Inf': 1 } })
    latency.reset()

    const inner = provider.histograms.get('latency_seconds')
    expect(provider.histogram).toHaveBeenCalledWith({
      name: 'latency_seconds',
      help: 'Latency.',
      buckets: [0.1, 1],
    })
    expect(inner?.observe).toHaveBeenCalledWith(0.3, { route: '/x' })
    expect(inner?.startTimer).toHaveBeenCalledWith({ route: '/x' })
    expect(inner?.reset).toHaveBeenCalledTimes(1)
  })

  it('may be declared before a provider is bonded; setProvider registers it', () => {
    const early = counter({ name: 'early_total', help: 'Declared before bonding.' })
    expect(() => early.inc()).toThrow(/No metrics provider bonded/)

    const provider = createFakeProvider()
    setProvider(provider)
    expect(registrations(provider.counter, 'early_total')).toBe(1)
    expect(provider.counters.has('early_total')).toBe(true)

    early.inc()
    early.inc(undefined, 4)
    expect(registrations(provider.counter, 'early_total')).toBe(1)
    expect(provider.counters.get('early_total')?.inc).toHaveBeenCalledTimes(2)
  })

  it('validates the definition immediately when a provider is already bonded', () => {
    setProvider(createFakeProvider())
    expect(() => counter({ name: '1-bad', help: 'x' })).toThrow(/bad name 1-bad/)
    expect(() => gauge({ name: 'bad name', help: 'x' })).toThrow(/bad name/)
    expect(() => histogram({ name: 'bad-name', help: 'x' })).toThrow(/bad name/)

    // Rejected declarations are not kept: a later provider bonds cleanly.
    expect(() => setProvider(createFakeProvider())).not.toThrow()
  })

  it('re-binds every declared metric to a newly bonded provider', () => {
    const first = createFakeProvider('first')
    setProvider(first)
    const jobs = counter({ name: 'jobs_total', help: 'Jobs.' })
    jobs.inc()

    const second = createFakeProvider('second')
    setProvider(second)
    expect(second.counters.has('jobs_total')).toBe(true)
    jobs.inc()

    expect(first.counters.get('jobs_total')?.inc).toHaveBeenCalledTimes(1)
    expect(second.counters.get('jobs_total')?.inc).toHaveBeenCalledTimes(1)
    expect(renderMetrics()).toBe('# rendered by second\n')
  })

  it('setProvider throws at startup listing every invalid metric declared before it', async () => {
    // A fresh module instance, so these invalid declarations stay out of the other tests.
    vi.resetModules()
    const fresh = await import('../index.js')
    fresh.counter({ name: '1-bad', help: 'x' })
    fresh.gauge({ name: 'bad name', help: 'x' })
    fresh.histogram({ name: 'fine_seconds', help: 'x' })

    const provider = createFakeProvider('strict')
    expect(() => fresh.setProvider(provider)).toThrow(
      'The "strict" metrics provider rejected metrics declared before setProvider():\n' +
        '- bad name 1-bad\n' +
        '- bad name bad name',
    )
    expect(fresh.getProvider()).toBe(provider)
    expect(provider.histograms.has('fine_seconds')).toBe(true)
    // Still reported on the next bond, until the declaration is fixed.
    expect(() => fresh.setProvider(createFakeProvider())).toThrow(/bad name 1-bad/)
  })
})
