import {
  safeStringify,
  createAxiomIngester,
  createProvider,
  retryAfterMs,
} from '@molecule/api-analytics-axiom'
import { createLogger } from '@molecule/api-logger-axiom'
const NativeDate = Date
const now = 1700000000123
globalThis.Date = class extends NativeDate {
  constructor(...a) {
    super(...(a.length ? a : [now]))
  }
  static now() {
    return now
  }
}
const rows = []
for (const kind of ['ingest', 'analytics', 'logger'])
  for (const [i, statuses] of [
    [200],
    [204],
    [200, 200],
    [400],
    [301],
    [429, 200],
    [503, 500, 200],
    [500, 500, 500],
    [0, 0, 0],
    [200],
    [200],
    [200],
    [200],
    [200],
    [200],
    [200],
  ].entries()) {
    const calls = [],
      warnings = [],
      inner = []
    const config = {
      token: i === 9 ? ' ' : ' demo ',
      dataset: i === 10 ? '' : ' app/a é ',
      orgId: i % 2 ? 'org' : '',
      edgeUrl: i % 2 ? ' https://edge.example.invalid/// ' : '',
      flushIntervalMs: 60000,
      maxBatchEvents: 500,
      maxBatchBytes: 1024,
      maxQueueEvents: i === 11 ? 2 : 100,
      maxQueueBytes: i === 12 ? 1024 : 5000,
      maxRetries: 2,
      retryBaseMs: 1,
      stamp: { service: 'example', env: 'test' },
    }
    const options = {
      ...config,
      warn: (message, detail) => warnings.push({ message, detail }),
      beforeSend: (doc) => (doc.skip ? null : doc),
      fetch: async (url, init) => {
        const status = statuses[calls.length % statuses.length]
        calls.push({
          url,
          headers: init.headers,
          method: init.method,
          events: init.body.split('\n').map((s) => JSON.parse(s)),
          status,
        })
        if (!status) throw new Error('offline')
        return new Response(status === 204 ? null : JSON.stringify({ failed: i === 2 ? 1 : 0 }), {
          status,
          headers: { 'retry-after': '0' },
        })
      },
    }
    const level = i % 2 ? 'warn' : 'trace',
      fieldsMode = i % 2 ? 'json' : 'object'
    const provider =
      kind === 'analytics'
        ? createProvider(options)
        : kind === 'logger'
          ? createLogger({
              ...options,
              level,
              fieldsMode,
              inner: Object.fromEntries(
                ['trace', 'debug', 'info', 'warn', 'error'].map((name) => [
                  name,
                  (...args) => inner.push({ name, args }),
                ]),
              ),
            })
          : createAxiomIngester(options)
    const row = {
      kind,
      config,
      level,
      fieldsMode,
      calls,
      warnings,
      inner,
      enabled: provider.enabled,
      deadline: i === 13 ? 0 : 5000,
      flush: i !== 13 && i !== 14,
    }
    if (kind === 'ingest') {
      for (const doc of [
        { a: 'a', skip: true },
        { message: 'é', x: 1 },
        { message: 'hello', env: 'other' },
        { message: 'long'.repeat(310) },
        ...Array.from({ length: 6 }, (_, n) => ({ n, line: 'z'.repeat(244) })),
      ])
        provider.ingest(doc)
    } else if (kind === 'analytics') {
      await provider.identify({
        userId: 'id',
        email: 'a@example.invalid',
        traits: { tier: 1, name: 'overwritten' },
      })
      await provider.track({
        name: 'demo',
        properties: { x: true },
        timestamp: new Date(1000),
        anonymousId: 'anon',
      })
      await provider.page({
        path: '/home',
        url: 'https://example.invalid/',
        properties: { key: 4 },
      })
      await provider.group('gid', { plan: 'paid' })
    } else {
      provider.trace('trace', 1)
      provider.debug('debug', false, { k: 'test' })
      provider.info('info', { a: 1 }, ['x', 1])
      provider.warn('warn', false, 2, { k: 1 }, { k: 2 }, null)
      provider.error({ nested: { a: true } }, 'failed')
    }
    if (row.flush) await provider.flush()
    if (provider.stats) row.after = provider.stats()
    await provider.shutdown({ deadlineMs: row.deadline })
    if (kind === 'ingest') {
      provider.ingest({ x: 1 })
      provider.ingest({ x: 2 })
    }
    if (provider.stats) row.final = provider.stats()
    rows.push(row)
  }
const delays = [
  null,
  '',
  '0',
  '0.5',
  '2',
  '75',
  'bad',
  new Date(now + 12345).toUTCString(),
  new Date(now - 3000).toUTCString(),
].map((value) => [value, retryAfterMs(value)])
const cycle = { n: 1 }
cycle.self = cycle
const bad = {
  get bad() {
    throw Error('bad')
  },
}
const safe = [null, cycle, [cycle, cycle], { amount: 999999999999999999999n }, bad].map(
  safeStringify,
)
const warnings = []
const broken = createAxiomIngester({
  token: 'demo',
  dataset: 'broken',
  warn: (message, detail) => warnings.push({ message, detail }),
})
broken.ingest({ bad })
broken.ingest({ bad })
console.log(JSON.stringify({ rows, delays, safe, warnings, stats: broken.stats() }))
