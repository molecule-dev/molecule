import { setTimeout as sleep } from 'node:timers/promises'
const queue = process.argv[2] === 'queue'
const { createProvider } = await import(
  queue ? '@molecule/api-webhook-queue' : '@molecule/api-webhook-http'
)
const config = {
  baseDelay: 2,
  maxDelay: 4,
  retryDelay: 2,
  signatureHeader: 'x-signature',
  concurrency: 2,
}
const options = { secret: 'test-signing', retryCount: 2, headers: { 'x-test': 'example' } }
const payload = { name: 'café/東京', enabled: true, ids: [1, 2] }
const p = createProvider(config)
const calls = []
const statuses = [503, 429, 201, 302, 200]
const ids = new Map()
function identity(id) {
  if (!ids.has(id)) ids.set(id, ids.size)
  return ids.get(id)
}
globalThis.fetch = async (url, { method, headers, body, redirect }) => {
  if (headers['x-webhook-delivery-id'])
    headers['x-webhook-delivery-id'] = identity(headers['x-webhook-delivery-id'])
  calls.push({ url: String(url), method, headers, body, redirect })
  return new Response('ok', { status: statuses.shift() ?? 500 })
}
async function error(fn) {
  try {
    await fn()
  } catch (e) {
    return e.message
  }
  throw new Error('Expected a rejection')
}
const { id, ...reg } = await p.register('https://8.8.8.8/hook', ['changed'], options)
const sameList = JSON.stringify(await p.list()) === JSON.stringify([{ id, ...reg }])
delete reg.createdAt
const missed = await p.dispatch('skipped', payload)
const first = (await p.dispatch('changed', payload))[0]
async function done(result) {
  for (let n = 0; n < 200; n++) {
    const logs = await p.getDeliveryLog(id)
    if (logs.find((d) => d.id === result.deliveryId)) return
    await sleep(5)
  }
  throw new Error('missing log')
}
await done(first)
await sleep(5)
const retry = await p.retry(first.deliveryId)
await done(retry)
function extract(logs) {
  return logs.map(
    ({ id: delivery, webhookId, event, payload, status, success, duration, deliveryKey }) => ({
      match: webhookId === id,
      event,
      payload,
      status,
      success,
      timed: duration >= 0,
      key: deliveryKey === undefined ? null : identity(deliveryKey),
      result:
        delivery === first.deliveryId ? 'first' : delivery === retry.deliveryId ? 'retry' : 'other',
    }),
  )
}
const logs = extract(await p.getDeliveryLog(id))
const page = extract(await p.getDeliveryLog(id, { offset: 1, limit: 1 }))
await p.unregister(id)
const errors = [
  await error(() => p.retry('gone')),
  await error(() => p.unregister('gone')),
  (await error(() => p.retry(first.deliveryId))).replace(id, 'ID'),
]
const blocked = []
for (const url of [
  'http://127.0.0.1/',
  'http://[::1]/',
  'http://169.254.169.254/',
  'https://10.0.0.5/',
  'http://100.64.0.1/',
  'http://[::ffff:127.0.0.1]/',
  'ftp://example.com/',
  'invalid',
]) {
  const { id: key } = await p.register(url, ['bad'], { retryCount: 0 })
  const [job] = await p.dispatch('bad', payload)
  for (let i = 0; i < 200 && !(await p.getDeliveryLog(key)).length; i++) await sleep(5)
  const [{ status, success }] = await p.getDeliveryLog(key)
  blocked.push({ url, status, success, accepted: job.status })
  await p.unregister(key)
}
process.stdout.write(
  JSON.stringify({
    config,
    options,
    payload,
    reg,
    sameList,
    missed,
    results: [first, retry].map(({ status, success, duration, webhookId }) => ({
      status,
      success,
      timed: duration >= 0,
      match: webhookId === id,
    })),
    calls,
    logs,
    page,
    errors,
    blocked,
  }),
)
