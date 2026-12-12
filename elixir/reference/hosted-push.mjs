import {
  createProvider,
  PUSH_SERVICE_LIMITS as limits,
} from '@molecule/api-push-notifications-molecule'
const sub = { endpoint: 'https://example.test/push', keys: { auth: 'a', p256dh: 'b' } }
const payload = { title: 'News' }
const options = { TTL: 3600 }
const requests = []
const provider = createProvider({
  apiKey: 'fixture',
  servicesUrl: 'https://example.test/services/',
})
const error = (e) => [e.message, e.status, e.errorKey, e.statusCode, e.headers, e.body]
let status = 200
let body = { statusCode: 201 }
globalThis.fetch = async (url, o) => {
  requests.push([url, o.method, o.headers.authorization, JSON.parse(o.body)])
  return new Response(JSON.stringify(body), { status })
}
const rows = []
for (const [
  subscription,
  data = payload,
  settings = null,
  code = 200,
  result = { statusCode: 201 },
] of [
  [sub, payload, options],
  [null],
  [{}],
  [{ endpoint: 'a' }],
  [{ ...sub, endpoint: 'x'.repeat(2049) }],
  [{ ...sub, keys: { auth: 'a', p256dh: 'b'.repeat(513) } }],
  [sub, {}],
  [sub, { title: '🙂'.repeat(1531) }],
  ...[200, 299, 300, 404, 410, 500].map((statusCode) => [
    sub,
    payload,
    null,
    200,
    { statusCode, headers: { a: 'b' }, body: 'data' },
  ]),
  ...[400, 401, 402, 413, 429, 503].map((n) => [
    sub,
    payload,
    null,
    n,
    { error: 'bad', errorKey: 'e' },
  ]),
]) {
  status = code
  body = result
  const row = { subscription, data, settings, status, body }
  try {
    row.value = await provider.send(subscription, data, settings)
  } catch (e) {
    row.error = error(e)
  }
  row.request = requests.pop()
  rows.push(row)
}
status = 200
body = { statusCode: 201 }
const batch = (await provider.sendMany([sub, {}, sub], payload)).map((r) => ({
  ...r,
  error: r.error ? error(r.error) : undefined,
}))
requests.length = 0
let rejected
try {
  provider.generateVapidKeys()
} catch (e) {
  rejected = error(e)
}
provider.configure()
const before = provider.getPublicKey() ?? null
status = 503
body = { error: 'wait' }
let failed
try {
  await provider.fetchPublicKey()
} catch (e) {
  failed = error(e)
}
status = 200
body = { publicKey: 'test-key' }
const keys = await Promise.all(Array.from({ length: 12 }, () => provider.fetchPublicKey()))
console.log(
  JSON.stringify({
    limits,
    rows,
    batch,
    sub,
    payload,
    rejected,
    before,
    failed,
    keys,
    after: provider.getPublicKey(),
    requests,
  }),
)
