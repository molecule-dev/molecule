import { PostHog } from 'posthog-node'
import { createProvider, shutdown, provider } from '@molecule/api-analytics-posthog'
const calls = []
process.env.POSTHOG_HOST = 'https://analytics.invalid'
process.env.POSTHOG_API_KEY = 'fixture'
for (const method of ['capture', 'identify', 'groupIdentify', 'flush', 'shutdown']) {
  PostHog.prototype[method] = function (input) {
    calls.push([method, input])
  }
}
const p = createProvider({
  apiKey: 'fixture',
  groupType: 'team',
  host: 'https://analytics.invalid',
})
await p.identify({
  userId: 'id',
  email: 'a@example.org',
  name: 'Ana',
  traits: { flag: false, name: 'custom' },
})
await p.identify({ userId: 'guest' })
await p.track({
  name: 'hit',
  userId: 'user',
  anonymousId: 'anon',
  timestamp: new Date('2025-01-02T03:04:05.987Z'),
  properties: { n: 2 },
})
await p.track({ name: 'guest', anonymousId: 'guest' })
await p.track({ name: 'unknown' })
await p.page({
  anonymousId: 'anon',
  name: 'home',
  category: 'visit',
  url: 'https://example.org/',
  path: '/',
  referrer: 'source',
  properties: { page_name: 'start' },
})
await p.page({})
await p.group('g', { score: 22 })
await p.group('g')
await p.reset()
await p.flush()
await provider.group('default')
await shutdown()
console.log(JSON.stringify(calls))
