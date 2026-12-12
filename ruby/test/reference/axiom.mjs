import {
  createProvider,
  axiomIngestUrl,
  retryAfterMs,
  safeStringify,
} from '@molecule/api-analytics-axiom'
import { createLogger } from '@molecule/api-logger-axiom'
const options = {
  token: ' fixture ',
  dataset: ' demo/one ',
  orgId: ' test ',
  edgeUrl: 'https://ingest.invalid///',
  env: 'dev',
  region: '',
  service: 'api',
  stamp: { app: 'chat' },
  retryBaseMs: 1,
  maxRetries: 2,
  warn: () => {},
  flushIntervalMs: 60000,
  beforeSend: (event) =>
    event.event === 'skip'
      ? null
      : { ...event, _time: event.event === 'sample' ? event._time : 'clock' },
}
function transport(requests, codes) {
  return async (url, { body, headers }) => {
    requests.push({ url, headers, documents: body.split('\n').map((line) => JSON.parse(line)) })
    const code = codes.shift() ?? 200
    if (code === 0) throw new Error('offline')
    return new Response(JSON.stringify({ failed: code === 201 ? 1 : 0 }), {
      status: code,
      headers: { 'retry-after': '0' },
    })
  }
}
async function run(codes, extra = {}) {
  const requests = []
  const p = createProvider({ ...options, ...extra, fetch: transport(requests, codes) })
  await p.identify({
    userId: 'id',
    email: 'a@example.org',
    name: 'Ana',
    traits: { flag: false, name: 'override' },
  })
  await p.track({
    name: 'sample',
    anonymousId: 'anon',
    timestamp: new Date('2025-01-02T03:04:05.987Z'),
    properties: { n: 2 },
  })
  await p.track({ name: 'skip' })
  await p.page({ name: 'home', path: '/', properties: { name: 'ignored' } })
  await p.group('group', { flag: true })
  const queued = p.stats()
  await p.flush()
  const flushed = p.stats()
  await p.shutdown()
  await p.track({ name: 'late' })
  return { enabled: p.enabled, dataset: p.dataset, queued, flushed, closed: p.stats(), requests }
}
async function logs(fieldsMode) {
  const requests = [],
    local = []
  const inner = Object.fromEntries(
    ['trace', 'debug', 'info', 'warn', 'error'].map((name) => [
      name,
      (...args) => local.push([name, ...args]),
    ]),
  )
  const p = createLogger({ ...options, inner, fieldsMode, fetch: transport(requests, []) })
  p.trace('trace')
  p.debug('quiet')
  p.info('hello', 1, true, { n: 2 }, { n: 3 }, null, [2])
  p.warn('warning')
  p.error({ n: 4 }, 'boom')
  await p.flush()
  await p.shutdown()
  return { requests, local }
}
const cases = [
  [[], {}],
  [[429, 503, 201], {}],
  [[0, 500, 502], {}],
  [[400], {}],
  [[], { maxQueueEvents: 2 }],
  [[], { token: '' }],
]
const cycle = { n: 1 }
cycle.me = cycle
console.log(
  JSON.stringify({
    cases: await Promise.all(cases.map(([codes, extra]) => run(codes, extra))),
    logs: [await logs('json'), await logs('object')],
    url: axiomIngestUrl('a b+/'),
    retry: ['0', '0.125', '123', 'wrong', null, 'Wed, 21 Oct 2015 07:28:00 GMT'].map(retryAfterMs),
    cycle: safeStringify(cycle),
  }),
)
