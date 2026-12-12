import { createProvider } from '@molecule/api-push-notifications-molecule'
const calls = []
const responses = [
  [200, { publicKey: 'cached' }],
  [200, { statusCode: 201, headers: { 'x-id': 'a' }, body: 'ok' }],
  [200, { statusCode: 410, headers: { gone: 'yes' }, body: 'dead' }],
  [200, { statusCode: 429, body: 'retry' }],
  ...[400, 401, 402, 413, 429, 503].map((status) => [
    status,
    { error: 'blocked', errorKey: 'denied' },
  ]),
  [502, 'not json'],
]
globalThis.fetch = async (url, init) => {
  const [status, data] = responses[calls.length]
  calls.push([url, init.method, init.headers.authorization, init.body])
  return new Response(typeof data === 'string' ? data : JSON.stringify(data), { status })
}
const provider = createProvider({ apiKey: 'demo', servicesUrl: 'https://example.test/' })
const good = { endpoint: 'https://example.test/web', keys: { p256dh: 'test', auth: 'ok' } }
const p = { title: 'test' }
const cases = []
async function run(method, ...args) {
  const record = { method, args }
  try {
    record.result = (await provider[method](...args)) ?? null
  } catch (e) {
    record.error = [
      e.message,
      e.status ?? e.statusCode,
      e.errorKey ?? null,
      e.headers ?? null,
      e.body ?? null,
    ]
  }
  cases.push(record)
}
await run('getPublicKey')
await run('generateVapidKeys')
await run('fetchPublicKey')
await run('fetchPublicKey')
await run('getPublicKey')
for (const subscription of [
  {},
  { endpoint: 'x' },
  { endpoint: 'a'.repeat(2049) },
  { ...good, keys: { auth: 'a'.repeat(513), p256dh: 'k' } },
])
  await run('send', subscription, p)
for (const payload of [{}, { title: '' }, { title: '🍃'.repeat(1600) }])
  await run('send', good, payload)
for (let n = 1; n < responses.length; n++) await run('send', good, p, { ttl: n })
console.log(JSON.stringify({ calls, responses, cases }))
