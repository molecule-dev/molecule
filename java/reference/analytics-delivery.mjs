import { createHttpAnalyticsProvider } from '@molecule/api-analytics-http'
import { createProvider } from '@molecule/api-analytics-axiom'
const now = Date.parse('2026-03-04T06:07:08.000Z')
globalThis.Date = class extends Date {
  constructor(...args) {
    super(...(args.length ? args : [now]))
  }
  static now() {
    return now
  }
}
const rows = []
for (let i = 0; i < 36; i++) {
  const errors = [],
    requests = []
  const config = {
    source: i % 2 ? 'demo' : undefined,
    url: i === 1 ? '' : process.argv[2] + '/http/' + i,
  }
  const analytics = createHttpAnalyticsProvider({
    ...config,
    onError: (e) => errors.push(e.message),
  })
  const setup = {
    service: 'test',
    env: 'dev',
    stamp: { custom: 123 },
    token: i === 1 ? '' : 'local',
    orgId: i % 3 ? 'org' : '',
    edgeUrl: process.argv[2],
    dataset: 'Test / 数据' + i,
    retryBaseMs: 1,
    maxRetries: 1,
    flushIntervalMs: 60000,
    maxBatchBytes: 1024,
    maxQueueEvents: i % 4 === 0 ? 2 : 10,
  }
  const axiom = createProvider({
    ...setup,
    warn: () => {},
    fetch: async (url, options) => {
      requests.push({
        url,
        headers: options.headers,
        body: options.body.split('\n').map((line) => JSON.parse(line)),
        method: options.method,
        redirect: options.redirect,
      })
      return fetch(url, options)
    },
  })
  const properties = { count: i, ok: false, text: i % 6 === 0 ? '語'.repeat(208) : 'test' }
  const user = {
    userId: 'alice',
    email: i % 2 ? 'a@example.org' : undefined,
    name: '',
    traits: { level: 2, email: 'unused' },
  }
  const event = {
    name: 'started',
    properties,
    userId: i % 2 ? 'user' : undefined,
    anonymousId: 'anon',
    timestamp: i % 2 ? new Date(now - 30000) : undefined,
  }
  const page = { name: 'Page', url: 'https://example.org/', properties, path: '/', userId: 'alice' }
  for (const provider of [analytics, axiom]) {
    await provider.identify(user)
    await provider.track(event)
    await provider.page(page)
    await provider.group('team', i % 2 ? properties : undefined)
  }
  const before = axiom.stats()
  await axiom.flush()
  const after = axiom.stats()
  await axiom.shutdown()
  await axiom.track(event)
  rows.push({
    config,
    setup,
    user,
    event,
    page,
    traits: i % 2 ? properties : undefined,
    requests,
    errors,
    before,
    after,
    end: axiom.stats(),
  })
}
process.stdout.write(JSON.stringify({ now, rows }))
