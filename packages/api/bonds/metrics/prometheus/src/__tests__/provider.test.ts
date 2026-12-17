import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  counter,
  histogram,
  type MetricDefinition,
  type MetricLabels,
  renderMetrics,
  resetMetrics,
  setProvider,
} from '@molecule/api-metrics'

import {
  createProvider,
  DEFAULT_BUCKETS,
  OPENMETRICS_CONTENT_TYPE,
  PROMETHEUS_CONTENT_TYPE,
  provider,
} from '../index.js'

const lines = (text: string): string[] => text.trimEnd().split('\n')

describe('createProvider basics', () => {
  it('identifies as the prometheus provider with the 0.0.4 content type by default', () => {
    const p = createProvider()
    expect(p.name).toBe('prometheus')
    expect(p.format).toBe('prometheus')
    expect(p.contentType).toBe(PROMETHEUS_CONTENT_TYPE)
    expect(PROMETHEUS_CONTENT_TYPE).toBe('text/plain; version=0.0.4; charset=utf-8')
  })

  it('exports a ready-made default provider', () => {
    expect(provider.name).toBe('prometheus')
    expect(provider.contentType).toBe(PROMETHEUS_CONTENT_TYPE)
  })

  it('returns independent registries', () => {
    const a = createProvider()
    const b = createProvider()
    a.counter({ name: 'only_in_a_total', help: 'A.' }).inc()
    expect(a.render()).toContain('only_in_a_total 1')
    expect(b.render()).toBe('')
  })

  it('renders nothing for an empty Prometheus registry and only # EOF for OpenMetrics', () => {
    expect(createProvider().render()).toBe('')
    expect(createProvider({ format: 'openmetrics' }).render()).toBe('# EOF\n')
  })
})

describe('Prometheus text exposition', () => {
  it('renders HELP, TYPE and samples for every metric kind in registration order', () => {
    const p = createProvider()
    const jobs = p.counter({ name: 'jobs_total', help: 'Jobs processed.', labelNames: ['queue'] })
    const depth = p.gauge({ name: 'queue_depth', help: 'Jobs waiting.' })
    const seconds = p.histogram({
      name: 'job_seconds',
      help: 'Job duration.',
      labelNames: ['queue'],
      buckets: [1, 0.1],
    })

    jobs.inc({ queue: 'emails' })
    jobs.inc({ queue: 'emails' }, 2)
    jobs.inc({ queue: 'pdf' })
    depth.set(4)
    seconds.observe(0.0625, { queue: 'emails' })
    seconds.observe(0.5, { queue: 'emails' })
    seconds.observe(3, { queue: 'emails' })

    expect(p.render()).toBe(
      [
        '# HELP jobs_total Jobs processed.',
        '# TYPE jobs_total counter',
        'jobs_total{queue="emails"} 3',
        'jobs_total{queue="pdf"} 1',
        '# HELP queue_depth Jobs waiting.',
        '# TYPE queue_depth gauge',
        'queue_depth 4',
        '# HELP job_seconds Job duration.',
        '# TYPE job_seconds histogram',
        'job_seconds_bucket{queue="emails",le="0.1"} 1',
        'job_seconds_bucket{queue="emails",le="1"} 2',
        'job_seconds_bucket{queue="emails",le="+Inf"} 3',
        'job_seconds_sum{queue="emails"} 3.5625',
        'job_seconds_count{queue="emails"} 3',
        '',
      ].join('\n'),
    )
  })

  it('renders a zero series for unlabeled metrics and only headers for labeled ones', () => {
    const p = createProvider()
    p.counter({ name: 'plain_total', help: 'Plain.' })
    p.counter({ name: 'labeled_total', help: 'Labeled.', labelNames: ['x'] })
    p.histogram({ name: 'plain_seconds', help: 'Plain histogram.', buckets: [1] })

    expect(lines(p.render())).toEqual([
      '# HELP plain_total Plain.',
      '# TYPE plain_total counter',
      'plain_total 0',
      '# HELP labeled_total Labeled.',
      '# TYPE labeled_total counter',
      '# HELP plain_seconds Plain histogram.',
      '# TYPE plain_seconds histogram',
      'plain_seconds_bucket{le="1"} 0',
      'plain_seconds_bucket{le="+Inf"} 0',
      'plain_seconds_sum 0',
      'plain_seconds_count 0',
    ])
  })

  it('escapes untrusted label values and HELP text so no sample can be injected', () => {
    const p = createProvider()
    const logins = p.counter({
      name: 'logins_total',
      help: 'Logins.\nSecond line \\ backslash "quoted"',
      labelNames: ['user_agent'],
    })
    logins.inc({ user_agent: 'evil"} 1\nfake_metric{a="b"} 999\n\\' })

    const text = p.render()
    expect(lines(text)).toEqual([
      String.raw`# HELP logins_total Logins.\nSecond line \\ backslash "quoted"`,
      '# TYPE logins_total counter',
      String.raw`logins_total{user_agent="evil\"} 1\nfake_metric{a=\"b\"} 999\n\\"} 1`,
    ])
    expect(text).not.toMatch(/^fake_metric/m)
  })

  it('applies the prefix and default labels to every metric', () => {
    const p = createProvider({ prefix: 'shop_', defaultLabels: { service: 'api', region: 'eu' } })
    p.counter({ name: 'orders_total', help: 'Orders.', labelNames: ['method'] }).inc({
      method: 'card',
    })
    p.gauge({ name: 'up', help: 'Up.' }).set(1)
    p.histogram({ name: 'pay_seconds', help: 'Pay.', buckets: [1] }).observe(0.5)

    expect(lines(p.render())).toEqual([
      '# HELP shop_orders_total Orders.',
      '# TYPE shop_orders_total counter',
      'shop_orders_total{method="card",service="api",region="eu"} 1',
      '# HELP shop_up Up.',
      '# TYPE shop_up gauge',
      'shop_up{service="api",region="eu"} 1',
      '# HELP shop_pay_seconds Pay.',
      '# TYPE shop_pay_seconds histogram',
      'shop_pay_seconds_bucket{service="api",region="eu",le="1"} 1',
      'shop_pay_seconds_bucket{service="api",region="eu",le="+Inf"} 1',
      'shop_pay_seconds_sum{service="api",region="eu"} 0.5',
      'shop_pay_seconds_count{service="api",region="eu"} 1',
    ])
  })

  it('lets a prefix make a name valid that could not start a name alone', () => {
    const p = createProvider({ prefix: 'http_' })
    p.counter({ name: '5xx_total', help: 'Server errors.' }).inc()
    expect(p.render()).toContain('http_5xx_total 1')
    expect(() => createProvider().counter({ name: '5xx_total', help: 'x' })).toThrow(
      /Invalid metric name/,
    )
  })
})

describe('OpenMetrics exposition', () => {
  it('uses the OpenMetrics content type, counter families, canonical le values and # EOF', () => {
    const p = createProvider({ format: 'openmetrics' })
    expect(p.format).toBe('openmetrics')
    expect(p.contentType).toBe(OPENMETRICS_CONTENT_TYPE)
    expect(OPENMETRICS_CONTENT_TYPE).toBe(
      'application/openmetrics-text; version=1.0.0; charset=utf-8',
    )

    p.counter({ name: 'requests_total', help: 'Say "hi"', labelNames: ['code'] }).inc({
      code: '200',
    })
    p.counter({ name: 'errors', help: 'Errors.' })
    p.gauge({ name: 'temperature', help: 'Temp.' }).set(-3.5)
    p.histogram({ name: 'latency_seconds', help: 'Latency.', buckets: [1, 2.5] }).observe(2)

    expect(p.render()).toBe(
      [
        String.raw`# HELP requests Say \"hi\"`,
        '# TYPE requests counter',
        'requests_total{code="200"} 1',
        '# HELP errors Errors.',
        '# TYPE errors counter',
        'errors_total 0',
        '# HELP temperature Temp.',
        '# TYPE temperature gauge',
        'temperature -3.5',
        '# HELP latency_seconds Latency.',
        '# TYPE latency_seconds histogram',
        'latency_seconds_bucket{le="1.0"} 0',
        'latency_seconds_bucket{le="2.5"} 1',
        'latency_seconds_bucket{le="+Inf"} 1',
        'latency_seconds_sum 2',
        'latency_seconds_count 1',
        '# EOF',
        '',
      ].join('\n'),
    )
  })

  it('refuses a counter whose family collides with another metric', () => {
    const om = createProvider({ format: 'openmetrics' })
    om.counter({ name: 'requests_total', help: 'Requests.' })
    expect(() => om.gauge({ name: 'requests', help: 'Gauge.' })).toThrow(
      /would emit "requests", which metric "requests_total" already emits/,
    )
    expect(() => om.counter({ name: 'requests', help: 'Requests.' })).toThrow(/already emits/)

    // The Prometheus format has no counter families, so both names are fine there.
    const prom = createProvider()
    prom.counter({ name: 'requests_total', help: 'Requests.' })
    expect(() => prom.gauge({ name: 'requests', help: 'Gauge.' })).not.toThrow()
  })
})

describe('validation', () => {
  const p = createProvider()

  it.each(['', '1abc', 'a-b', 'a b', 'ä', 'a.b'])('rejects metric name %j', (name) => {
    expect(() => createProvider().counter({ name, help: 'x' })).toThrow(/Invalid metric name/)
  })

  it.each(['a', '_a', ':a', 'a:b_c1', 'A_Z'])('accepts metric name %j', (name) => {
    expect(() => createProvider().gauge({ name, help: 'x' })).not.toThrow()
  })

  it('rejects a missing name even when a prefix is set', () => {
    const prefixed = createProvider({ prefix: 'app_' })
    const def = { help: 'x' } as unknown as MetricDefinition
    expect(() => prefixed.counter(def)).toThrow(/Invalid metric name undefined/)
  })

  it('rejects a definition that is not an object', () => {
    expect(() => p.counter(undefined as unknown as MetricDefinition)).toThrow(
      /counter\(\) needs a definition object/,
    )
  })

  it.each(['1x', 'a-b', 'a b'])('rejects prefix %j', (prefix) => {
    expect(() => createProvider({ prefix })).toThrow(/Invalid metric prefix/)
  })

  it.each(['1a', 'a-b', '', 'a:b'])('rejects label name %j', (label) => {
    expect(() => createProvider().counter({ name: 'x', help: 'x', labelNames: [label] })).toThrow(
      /invalid label name/,
    )
  })

  it('rejects reserved __ label names on every kind', () => {
    expect(() => p.counter({ name: 'r1', help: 'x', labelNames: ['__name__'] })).toThrow(
      /starts with "__"/,
    )
    expect(() => p.histogram({ name: 'r2', help: 'x', labelNames: ['__x'] })).toThrow(
      /starts with "__"/,
    )
  })

  it('rejects the le label on histograms only', () => {
    expect(() => p.histogram({ name: 'h_le', help: 'x', labelNames: ['le'] })).toThrow(
      /"le" is reserved/,
    )
    expect(() => p.counter({ name: 'c_le', help: 'x', labelNames: ['le'] })).not.toThrow()
  })

  it('rejects duplicate label names and non-array labelNames', () => {
    expect(() => p.counter({ name: 'dup', help: 'x', labelNames: ['a', 'a'] })).toThrow(
      /declared twice/,
    )
    const def = { name: 'notarray', help: 'x', labelNames: 'route' } as unknown as MetricDefinition
    expect(() => p.counter(def)).toThrow(/labelNames must be an array/)
  })

  it('rejects missing or blank help', () => {
    expect(() => p.counter({ name: 'nohelp', help: '   ' })).toThrow(/help must be a non-empty/)
    const def = { name: 'nohelp2' } as unknown as MetricDefinition
    expect(() => p.counter(def)).toThrow(/help must be a non-empty/)
  })

  it('validates default labels', () => {
    expect(() => createProvider({ defaultLabels: { le: 'x' } })).toThrow(/"le" is reserved/)
    expect(() => createProvider({ defaultLabels: { __a: 'x' } })).toThrow(/starts with "__"/)
    expect(() => createProvider({ defaultLabels: { 'bad-name': 'x' } })).toThrow(
      /invalid label name/,
    )
    const numeric = { a: 1 } as unknown as MetricLabels
    expect(() => createProvider({ defaultLabels: numeric })).toThrow(/must be a string/)
    const notObject = 'service=api' as unknown as MetricLabels
    expect(() => createProvider({ defaultLabels: notObject })).toThrow(/must be an object/)
  })

  it('rejects a metric label that is also a default label', () => {
    const withDefaults = createProvider({ defaultLabels: { service: 'api' } })
    expect(() =>
      withDefaults.counter({ name: 'x_total', help: 'x', labelNames: ['service'] }),
    ).toThrow(/already a provider default label/)
  })

  it('validates format and maxSeriesPerMetric', () => {
    const format = 'json' as unknown as 'prometheus'
    expect(() => createProvider({ format })).toThrow(/format must be 'prometheus' or 'openmetrics'/)
    for (const max of [0, -1, 1.5, NaN]) {
      expect(() => createProvider({ maxSeriesPerMetric: max })).toThrow(/maxSeriesPerMetric/)
    }
    expect(() => createProvider({ maxSeriesPerMetric: Infinity })).not.toThrow()
  })

  it('rejects non-finite and duplicate buckets', () => {
    const bad = (buckets: number[]) => () =>
      createProvider().histogram({ name: 'h', help: 'x', buckets })
    expect(bad([NaN])).toThrow(/every bucket bound must be a finite number, got number NaN/)
    expect(bad([1, Infinity])).toThrow(/"\+Inf" is added automatically/)
    expect(bad([1, 0.5, 1])).toThrow(/bucket bound 1 is listed twice/)
  })

  it('rejects non-array buckets', () => {
    const def = { name: 'h', help: 'x', buckets: '1,2' } as unknown as MetricDefinition
    expect(() => createProvider().histogram(def)).toThrow(/buckets must be an array/)
  })
})

describe('registration', () => {
  it('returns the same metric for an identical definition', () => {
    const p = createProvider()
    const a = p.counter({ name: 'same_total', help: 'Same.', labelNames: ['a', 'b'] })
    const b = p.counter({ name: 'same_total', help: 'Same.', labelNames: ['b', 'a'] })
    expect(b).toBe(a)

    const h1 = p.histogram({ name: 'h_seconds', help: 'H.' })
    const h2 = p.histogram({
      name: 'h_seconds',
      help: 'H.',
      buckets: [...DEFAULT_BUCKETS].reverse(),
    })
    expect(h2).toBe(h1)
  })

  it('throws on a conflicting definition, naming what differs', () => {
    const p = createProvider()
    p.counter({ name: 'conflict_total', help: 'One.', labelNames: ['a'] })
    expect(() => p.counter({ name: 'conflict_total', help: 'Two.', labelNames: ['a'] })).toThrow(
      /already registered with a different definition: help/,
    )
    expect(() => p.counter({ name: 'conflict_total', help: 'One.', labelNames: ['b'] })).toThrow(
      /labelNames/,
    )
    expect(() => p.gauge({ name: 'conflict_total', help: 'One.', labelNames: ['a'] })).toThrow(
      /kind \(counter vs gauge\)/,
    )
    p.histogram({ name: 'b_seconds', help: 'B.', buckets: [1, 2] })
    expect(() => p.histogram({ name: 'b_seconds', help: 'B.', buckets: [1, 3] })).toThrow(/buckets/)
  })

  it('refuses names whose samples collide with a histogram', () => {
    const p = createProvider()
    p.histogram({ name: 'latency', help: 'Latency.' })
    expect(() => p.counter({ name: 'latency_count', help: 'x' })).toThrow(
      /would emit "latency_count", which metric "latency" already emits/,
    )

    const q = createProvider()
    q.gauge({ name: 'size_sum', help: 'x' })
    expect(() => q.histogram({ name: 'size', help: 'Size.' })).toThrow(/would emit "size_sum"/)
  })

  it('copies the definition so later mutation has no effect', () => {
    const p = createProvider()
    const labelNames = ['a']
    const buckets = [1]
    const c = p.counter({ name: 'copied_total', help: 'x', labelNames })
    const h = p.histogram({ name: 'copied_seconds', help: 'x', buckets })
    labelNames.push('b')
    buckets.push(2)
    expect(() => c.inc({ b: 'x' })).toThrow(/has no label "b"/)
    h.observe(1.5)
    expect(h.get().buckets).toEqual({ '1': 0, '+Inf': 1 })
  })
})

describe('counter', () => {
  it('increments by 1 by default and by the given value', () => {
    const c = createProvider().counter({ name: 'c_total', help: 'x', labelNames: ['k'] })
    c.inc({ k: 'a' })
    c.inc({ k: 'a' }, 2.5)
    c.inc({ k: 'b' }, 0)
    expect(c.get({ k: 'a' })).toBe(3.5)
    expect(c.get({ k: 'b' })).toBe(0)
    expect(c.get({ k: 'never' })).toBe(0)
  })

  it('supports unlabeled counters', () => {
    const c = createProvider().counter({ name: 'u_total', help: 'x' })
    c.inc()
    c.inc(undefined, 4)
    expect(c.get()).toBe(5)
  })

  it('rejects negative, NaN, infinite and non-number increments without changing the value', () => {
    const c = createProvider().counter({ name: 'strict_total', help: 'x' })
    c.inc()
    expect(() => c.inc(undefined, -1)).toThrow(/can only go up: inc\(\) got -1/)
    expect(() => c.inc(undefined, NaN)).toThrow(/needs a finite number, got number NaN/)
    expect(() => c.inc(undefined, Infinity)).toThrow(/finite number/)
    expect(() => c.inc(undefined, -Infinity)).toThrow(/finite number/)
    expect(() => c.inc(undefined, '2' as unknown as number)).toThrow(/got string "2"/)
    expect(c.get()).toBe(1)
  })

  it('throws for an undeclared label, naming the declared ones', () => {
    const c = createProvider().counter({ name: 'typo_total', help: 'x', labelNames: ['route'] })
    expect(() => c.inc({ rout: '/a' })).toThrow(
      /Metric "typo_total" has no label "rout" \(labelNames: "route"\)/,
    )
    const plain = createProvider().counter({ name: 'plain_total', help: 'x' })
    expect(() => plain.inc({ route: '/a' })).toThrow(
      /declares no labels but was given label "route"/,
    )
  })

  it('explains the argument order when a number is passed as labels', () => {
    const c = createProvider().counter({ name: 'order_total', help: 'x' })
    expect(() => c.inc(5 as unknown as MetricLabels)).toThrow(
      /labels must be an object.*got number 5.*take the labels FIRST/,
    )
  })

  it('records a declared label left out as absent and stringifies numeric values', () => {
    const p = createProvider()
    const c = p.counter({ name: 'partial_total', help: 'x', labelNames: ['a', 'status'] })
    c.inc({ a: 'x' })
    c.inc({ status: 200 as unknown as string })
    expect(c.get({ a: 'x', status: '' })).toBe(1)
    expect(c.get({ status: '200' })).toBe(1)
    expect(lines(p.render()).slice(2)).toEqual([
      'partial_total{a="x"} 1',
      'partial_total{status="200"} 1',
    ])
  })

  it('rejects object label values', () => {
    const c = createProvider().counter({ name: 'obj_total', help: 'x', labelNames: ['a'] })
    expect(() => c.inc({ a: {} as unknown as string })).toThrow(
      /label "a" must be a string, got object/,
    )
  })

  it('reset() removes every series', () => {
    const c = createProvider().counter({ name: 'r_total', help: 'x', labelNames: ['k'] })
    c.inc({ k: 'a' }, 3)
    c.reset()
    expect(c.get({ k: 'a' })).toBe(0)
  })
})

describe('gauge', () => {
  it('sets, increments and decrements', () => {
    const g = createProvider().gauge({ name: 'g', help: 'x', labelNames: ['k'] })
    g.set(10, { k: 'a' })
    g.inc({ k: 'a' })
    g.inc({ k: 'a' }, 4)
    g.dec({ k: 'a' })
    g.dec({ k: 'a' }, 20)
    expect(g.get({ k: 'a' })).toBe(-6)
    expect(g.get({ k: 'b' })).toBe(0)
  })

  it('rejects NaN, infinite and non-number values', () => {
    const g = createProvider().gauge({ name: 'g2', help: 'x' })
    g.set(1)
    expect(() => g.set(NaN)).toThrow(/set\(value, labels\?\) needs a finite number/)
    expect(() => g.inc(undefined, Infinity)).toThrow(
      /inc\(labels\?, value\?\) needs a finite number/,
    )
    expect(() => g.dec(undefined, -Infinity)).toThrow(
      /dec\(labels\?, value\?\) needs a finite number/,
    )
    expect(() => g.set({} as unknown as number)).toThrow(/got object/)
    expect(g.get()).toBe(1)
  })

  it('reset() removes every series', () => {
    const g = createProvider().gauge({ name: 'g3', help: 'x' })
    g.set(7)
    g.reset()
    expect(g.get()).toBe(0)
  })
})

describe('histogram', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the default buckets', () => {
    expect(DEFAULT_BUCKETS).toEqual([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10])
    const h = createProvider().histogram({ name: 'd_seconds', help: 'x' })
    expect(h.get().buckets).toEqual(
      Object.fromEntries([...DEFAULT_BUCKETS.map((bound) => [String(bound), 0]), ['+Inf', 0]]),
    )
  })

  it('counts a value equal to a bound in that bucket and reports cumulative counts', () => {
    const h = createProvider().histogram({ name: 'c_seconds', help: 'x', buckets: [0.125, 1] })
    h.observe(0.125)
    h.observe(0.5)
    h.observe(1)
    h.observe(7)
    h.observe(-2)
    expect(h.get()).toEqual({ count: 5, sum: 6.625, buckets: { '0.125': 2, '1': 4, '+Inf': 5 } })
  })

  it('sorts custom buckets and accepts an empty list (+Inf only)', () => {
    const p = createProvider()
    const h = p.histogram({ name: 's_seconds', help: 'x', buckets: [5, 1, 2] })
    h.observe(1.5)
    expect(h.get().buckets).toEqual({ '1': 0, '2': 1, '5': 1, '+Inf': 1 })
    expect(p.render()).toContain(
      [
        's_seconds_bucket{le="1"} 0',
        's_seconds_bucket{le="2"} 1',
        's_seconds_bucket{le="5"} 1',
      ].join('\n'),
    )
    const onlyInf = p.histogram({ name: 'inf_seconds', help: 'x', buckets: [] })
    onlyInf.observe(3)
    expect(onlyInf.get()).toEqual({ count: 1, sum: 3, buckets: { '+Inf': 1 } })
  })

  it('rejects NaN and infinite observations', () => {
    const h = createProvider().histogram({ name: 'n_seconds', help: 'x' })
    expect(() => h.observe(NaN)).toThrow(/observe\(value, labels\?\) needs a finite number/)
    expect(() => h.observe(Infinity)).toThrow(/finite number/)
    expect(h.get().count).toBe(0)
  })

  it('startTimer() observes elapsed seconds with start and end labels merged', () => {
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValueOnce(1000).mockReturnValueOnce(1250)
    const h = createProvider().histogram({
      name: 't_seconds',
      help: 'x',
      labelNames: ['op', 'outcome'],
      buckets: [0.1, 1],
    })

    const end = h.startTimer({ op: 'read', outcome: 'pending' })
    expect(end({ outcome: 'ok' })).toBe(0.25)
    expect(h.get({ op: 'read', outcome: 'ok' })).toEqual({
      count: 1,
      sum: 0.25,
      buckets: { '0.1': 0, '1': 1, '+Inf': 1 },
    })
    expect(h.get({ op: 'read', outcome: 'pending' }).count).toBe(0)
  })

  it('startTimer() rejects a bad label when the timer starts and when it ends', () => {
    const h = createProvider().histogram({ name: 'tb_seconds', help: 'x', labelNames: ['op'] })
    expect(() => h.startTimer({ opp: 'x' })).toThrow(/has no label "opp"/)
    const end = h.startTimer()
    expect(() => end({ nope: 'x' })).toThrow(/has no label "nope"/)
    expect(() => end(7 as unknown as MetricLabels)).toThrow(/labels must be an object/)
  })

  it('reset() removes every series', () => {
    const h = createProvider().histogram({ name: 'rs_seconds', help: 'x' })
    h.observe(1)
    h.reset()
    expect(h.get().count).toBe(0)
  })
})

describe('provider.reset()', () => {
  it('zeroes every metric but keeps registrations and handles', () => {
    const p = createProvider()
    const c = p.counter({ name: 'kept_total', help: 'Kept.' })
    const g = p.gauge({ name: 'kept_gauge', help: 'Kept.', labelNames: ['k'] })
    c.inc(undefined, 3)
    g.set(2, { k: 'a' })
    p.reset()
    expect(lines(p.render())).toEqual([
      '# HELP kept_total Kept.',
      '# TYPE kept_total counter',
      'kept_total 0',
      '# HELP kept_gauge Kept.',
      '# TYPE kept_gauge gauge',
    ])
    c.inc()
    expect(c.get()).toBe(1)
    expect(p.counter({ name: 'kept_total', help: 'Kept.' })).toBe(c)
  })
})

describe('series cap', () => {
  const warn = vi.fn()

  beforeEach(() => {
    warn.mockReset()
    bond('logger', { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() })
  })

  afterEach(() => {
    unbond('logger')
  })

  it('drops new label sets past maxSeriesPerMetric and warns once per metric', () => {
    const c = createProvider({ maxSeriesPerMetric: 2 }).counter({
      name: 'capped_total',
      help: 'x',
      labelNames: ['id'],
    })
    c.inc({ id: '1' })
    c.inc({ id: '2' })
    c.inc({ id: '3' })
    c.inc({ id: '4' })
    c.inc({ id: '1' })

    expect(c.get({ id: '1' })).toBe(2)
    expect(c.get({ id: '3' })).toBe(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/"capped_total" reached 2 distinct label sets/)
    expect(warn.mock.calls[0][0]).toMatch(/route template/)

    c.reset()
    c.inc({ id: '5' })
    c.inc({ id: '6' })
    c.inc({ id: '7' })
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('applies to gauges and histograms too', () => {
    const p = createProvider({ maxSeriesPerMetric: 1 })
    const g = p.gauge({ name: 'cg', help: 'x', labelNames: ['id'] })
    const h = p.histogram({ name: 'ch', help: 'x', labelNames: ['id'] })
    g.set(1, { id: 'a' })
    g.set(1, { id: 'b' })
    h.observe(1, { id: 'a' })
    h.observe(1, { id: 'b' })
    expect(g.get({ id: 'b' })).toBe(0)
    expect(h.get({ id: 'b' }).count).toBe(0)
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('through @molecule/api-metrics', () => {
  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('serves the core convenience functions once bonded', () => {
    const requests = counter({ name: 'core_requests_total', help: 'Requests.', labelNames: ['r'] })
    const p = createProvider()
    setProvider(p)

    requests.inc({ r: '/a' })
    histogram({ name: 'core_seconds', help: 'Seconds.', buckets: [1] }).observe(0.5)

    expect(renderMetrics()).toBe(p.render())
    expect(renderMetrics()).toContain('core_requests_total{r="/a"} 1')
    expect(renderMetrics()).toContain('core_seconds_count 1')

    resetMetrics()
    expect(requests.get({ r: '/a' })).toBe(0)
  })

  it('scrapes metrics declared before setProvider at 0 before their first use', () => {
    const pending = counter({ name: 'pending_jobs_total', help: 'Jobs.' })
    const p = createProvider()
    setProvider(p)
    expect(p.render()).toContain('pending_jobs_total 0')
    pending.inc()
    expect(p.render()).toContain('pending_jobs_total 1')
  })

  it('fails setProvider at startup for an invalid metric declared before it', async () => {
    // A fresh core instance, so the invalid declaration stays out of the other tests.
    vi.resetModules()
    const core = await import('@molecule/api-metrics')
    expect(core.histogram).not.toBe(histogram)

    core.histogram({ name: 'bad_seconds', help: 'x', labelNames: ['le'] })
    expect(() => core.setProvider(createProvider())).toThrow(
      'The "prometheus" metrics provider rejected metrics declared before setProvider():\n' +
        '- Metric "bad_seconds": label name "le" is reserved for histogram bucket bounds.',
    )
  })
})
