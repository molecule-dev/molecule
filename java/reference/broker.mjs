import { createProvider as geo } from '@molecule/api-geolocation-molecule'
import { createProvider as decide } from '@molecule/api-ai-decisions-molecule'
import { createProvider as search } from '@molecule/api-web-search-molecule'
import { createProvider as push } from '@molecule/api-push-notifications-molecule'
const factories = { geo, decide, search, push }
const sub = { endpoint: 'https://example.invalid/send', keys: { auth: 'a', p256dh: 'key' } }
const input = {
  state: 'sample',
  questions: { q: { type: 'yesNo', instructions: 'Visible?' } },
  model: 'omit',
  minConfidence: 0,
  images: [],
}
const cases = {
  geo: ['geocode', ['Río'], [{ lat: 1.5, lng: -2.75, formattedAddress: 'Location' }]],
  decide: [
    'decide',
    [input],
    {
      answers: { q: { type: 'yesNo', answer: true, confidence: 0.99 } },
      model: 'hosted',
      usage: { inputTokens: 12, outputTokens: 4 },
    },
  ],
  search: [
    'search',
    ['JVM', { count: 0, country: 'us', searchLang: 'en' }],
    { query: 'JVM', results: [{ title: 'Result', url: 'https://example.invalid' }] },
  ],
  push: [
    'send',
    [sub, { title: 'Title' }, { ttl: 42 }],
    { statusCode: 201, headers: {}, body: 'ok' },
  ],
}
async function run(
  id,
  method,
  args,
  data,
  status = 200,
  apiKey = 'fixture',
  servicesUrl = 'https://example.invalid/api///',
) {
  const requests = []
  const response = typeof data === 'string' ? data : JSON.stringify(data)
  globalThis.fetch = async (url, options) => {
    const headers = new Headers(options.headers)
    requests.push([
      url,
      options.method,
      headers.get('authorization'),
      headers.get('content-type'),
      JSON.parse(options.body),
    ])
    return new Response(response, { status })
  }
  let result
  try {
    const provider = factories[id]({ apiKey, servicesUrl })
    if (method === 'key')
      result = [
        provider.getPublicKey(),
        ...(await Promise.all([provider.fetchPublicKey(), provider.fetchPublicKey()])),
        provider.getPublicKey(),
      ]
    else if (method === 'url') result = true
    else result = await provider[method](...args)
  } catch (e) {
    result = {
      message: e.message,
      status: e.status,
      errorKey: e.errorKey,
      statusCode: e.statusCode,
      headers: e.headers,
      body: e.body,
    }
  }
  console.log(
    JSON.stringify({ id, method, args, response, status, apiKey, servicesUrl, requests, result }),
  )
}
for (const [id, [method, args, data]] of Object.entries(cases)) {
  await run(id, method, args, data)
  await run(id, method, args, data, 200, '')
  for (const status of [400, 401, 402, 403, 413, 429, 500, 502, 503]) {
    await run(id, method, args, { error: 'rejected', errorKey: 'example' }, status)
    await run(id, method, args, {}, status)
    await run(id, method, args, 'invalid!', status)
  }
  for (const url of [
    'http://localhost:9000',
    'http://[::1]:8000',
    'http://127.0.0.1',
    'http://10.2.3.4',
    'http://172.31.0.1',
    'http://172.32.0.1',
    'http://192.168.3.1',
    'http://host.docker.internal',
    'https://example.com',
    'http://example.org',
    'ftp://localhost',
    'bogus',
  ])
    await run(id, 'url', [], {}, 200, 'fixture', url)
}
for (const value of ['', '  ', 'x'.repeat(301), 'a'.repeat(300)])
  await run('geo', 'geocode', [value], [])
for (const pair of [
  [-90, 180],
  [90, -180],
  [0, 0],
  [90.01, 0],
  [0, -181],
])
  await run('geo', 'reverseGeocode', pair, [])
for (let i = 0; i < 60; i++)
  await run(
    'geo',
    'distance',
    [{ lat: i - 40, lng: i }, { lat: i, lng: i - 80 }, i % 2 ? 'km' : 'mi'],
    [],
  )
for (const value of ['', 'x'.repeat(401), 'a'.repeat(400)])
  await run('search', 'search', [value, { country: '', searchLang: '' }], {
    query: value,
    results: [],
  })
for (const value of [
  { questions: {} },
  { questions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, input.questions.q])) },
  { state: 'x'.repeat(100001) },
])
  await run('decide', 'decide', [{ ...input, ...value }], {})
for (const statusCode of [404, 410, 429, 500])
  await run('push', 'send', cases.push[1], { statusCode, headers: { retry: '1' }, body: 'gone' })
for (const value of [
  {},
  { endpoint: 'x' },
  { ...sub, endpoint: 'x'.repeat(2049) },
  { ...sub, keys: { auth: 'x'.repeat(513), p256dh: 'k' } },
])
  await run('push', 'send', [value, { title: 'test' }], {})
for (const title of ['', 'x'.repeat(3072)]) await run('push', 'send', [sub, { title }], {})
await run('push', 'generateVapidKeys', [], {})
await run('push', 'key', [], { publicKey: 'test-key' })
