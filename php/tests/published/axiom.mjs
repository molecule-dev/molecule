import { createProvider } from '@molecule/api-analytics-axiom'
const requests = []
const replies = [
  [503, {}],
  [200, { failed: 1 }],
  [401, {}],
  [200, {}],
]
const options = {
  edgeUrl: 'https://example.test/edge/',
  orgId: 'sample',
  env: 'testing',
  service: 'store',
  maxRetries: 1,
  retryBaseMs: 1,
  maxBatchBytes: 1024,
  maxQueueEvents: 4,
  flushIntervalMs: 60000,
}
const p = createProvider({
  ...options,
  token: 'example',
  dataset: 'x / y',
  warn: () => {},
  fetch: async (url, init) => {
    const headers = new Headers(init.headers)
    requests.push({
      url,
      method: init.method,
      content: headers.get('content-type'),
      auth: headers.get('authorization'),
      org: headers.get('x-axiom-org-id'),
      events: init.body.split('\n').map((line) => JSON.parse(line)),
    })
    const [status, body] = replies[requests.length - 1]
    return Response.json(body, { status })
  },
})
const user = {
  userId: 'alice',
  email: 'alice@example.test',
  traits: { email: 'other', name: 'ignored', role: 'owner' },
}
const event = {
  anonymousId: 'anon',
  name: 'test',
  timestamp: new Date('2026-01-02T03:04:05.001Z'),
  properties: { total: 1 },
}
const page = {
  name: 'product',
  path: '/product',
  userId: 'alice',
  properties: { category: 'ignored', count: 3 },
}
const stats = [p.stats()]
await p.track({ name: 'too big', properties: { text: 'z'.repeat(2048) } })
await p.identify(user)
await p.track(event)
await p.page(page)
await p.group('team', { priority: 1 })
await p.group('overflow')
stats.push(p.stats())
await p.flush()
stats.push(p.stats())
await p.track(event)
await p.flush()
stats.push(p.stats())
await p.track(event)
await p.shutdown()
await p.track(event)
stats.push(p.stats())
console.log(JSON.stringify({ user, event, page, options, stats, requests, replies }))
