import {
  createProvider,
  createAxiomIngester,
  axiomIngestUrl,
  retryAfterMs,
} from '@molecule/api-analytics-axiom'
import { createLogger, splitLogArgs } from '@molecule/api-logger-axiom'
const requests = [],
  warnings = []
const opts = {
  token: 'fixture',
  dataset: 'a b',
  orgId: 'tenant',
  edgeUrl: 'https://fixture.invalid/',
  flushIntervalMs: 60000,
  maxBatchEvents: 20,
  maxQueueEvents: 4,
  maxBatchBytes: 1024,
  maxRetries: 1,
  retryBaseMs: 1,
  service: 'test',
  env: 'ci',
  stamp: { source: 'demo' },
  beforeSend: (e) =>
    e.event === 'hidden' ? null : { ...e, _time: e._time.startsWith('2001') ? e._time : 'clock' },
  warn: (message, detail) => warnings.push({ message, detail }),
  fetch: async (url, { body, headers }) => {
    requests.push({ url, headers, events: body.split('\n').map((s) => JSON.parse(s)) })
    const response = responses.shift() ?? [200, {}]
    return Response.json(response[1], { status: response[0], headers: { 'retry-after': '0' } })
  },
}
const responses = [
  [429, {}],
  [200, { failed: 1 }],
  [401, {}],
  [503, {}],
  [503, {}],
]
const analytics = createProvider(opts)
const operations = [
  [
    'identify',
    { userId: 'id', email: 'a@example.test', traits: { city: 'London', name: 'discard' } },
  ],
  ['track', { name: 'hidden' }],
  [
    'track',
    {
      name: 'test',
      timestamp: new Date('2001-01-01'),
      properties: { count: 3 },
      anonymousId: 'anon',
    },
  ],
  ['page', { path: '/one', category: 'book', properties: { title: 'meta', referrer: 'discard' } }],
  ['group', 'team', { name: 'staff' }],
  ['track', { name: 'dropped' }],
]
for (const [op, ...args] of operations) await analytics[op](...args)
const stats = [analytics.stats()]
await analytics.flush()
stats.push(analytics.stats())
for (const name of ['bad', 'retry', 'ok']) {
  await analytics.track({ name })
  await analytics.flush()
  stats.push(analytics.stats())
}
await analytics.track({ name: 'x'.repeat(1500) })
await analytics.shutdown()
await analytics.track({ name: 'late' })
stats.push(analytics.stats())
const batches = requests.splice(0)
const args = [
  ['debug', 'disabled'],
  ['info', 'hello', 34, true, { x: 1 }, { city: 'Paris', x: 3 }, [1, 2], null],
  ['warn', 'zero'],
  ['error', { code: 'error' }],
]
const logs = []
for (const fieldsMode of ['json', 'object']) {
  const inner = []
  const logger = createLogger({
    ...opts,
    fieldsMode,
    inner: Object.fromEntries(args.map(([k]) => [k, (...values) => inner.push([k, ...values])])),
  })
  for (const [op, ...values] of args) logger[op](...values)
  await logger.flush()
  await logger.shutdown()
  logs.push({ fieldsMode, inner, batches: requests.splice(0) })
}
const disabled = createAxiomIngester({ token: '', dataset: 'disabled' })
disabled.ingest({ x: 'ignored' })
console.log(
  JSON.stringify({
    operations,
    batches,
    stats,
    warnings,
    args,
    logs,
    split: args.map(([, ...values]) => splitLogArgs(values)),
    disabled: disabled.stats(),
    url: axiomIngestUrl('a b'),
    delays: [null, 'bad', '0.5', '1', '10000'].map((k) => [k, retryAfterMs(k)]),
  }),
)
