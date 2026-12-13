import { PostHog } from 'posthog-node'
import { createProvider } from '@molecule/api-analytics-posthog'
const calls = []
for (const method of ['identify', 'capture', 'groupIdentify', 'flush'])
  PostHog.prototype[method] = function (input) {
    calls.push([method, input])
  }
const provider = createProvider({ apiKey: 'testing', groupType: 'team' })
const inputs = [
  [
    'identify',
    { userId: 'A', email: 'a@example.test', name: 'Alex', traits: { name: 'B', admin: false } },
  ],
  [
    'track',
    {
      name: 'example',
      anonymousId: 'xyz',
      timestamp: new Date('2025-02-01T10:20:30Z'),
      properties: { value: 0 },
    },
  ],
  ['track', { name: 'fallback' }],
  [
    'page',
    {
      userId: 'A',
      anonymousId: 'xyz',
      url: 'https://example.test/x',
      path: '/x',
      name: 'test',
      category: 'page',
      referrer: 'home',
      properties: { $pathname: '/override' },
    },
  ],
  ['group', 'group1', { count: 4 }],
  ['reset'],
  ['flush'],
]
for (const [method, ...args] of inputs) await provider[method](...args)
console.log(JSON.stringify({ inputs, calls }))
