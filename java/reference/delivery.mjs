import { createWebhookCaptureProvider as webhook } from '@molecule/api-webhook-capture'
import { createPushCaptureProvider as push } from '@molecule/api-push-capture'
import { setSink } from '@molecule/api-activity'
import assert from 'node:assert/strict'
process.env.VAPID_PUBLIC_KEY = 'fixture'
const rows = [],
  events = []
const captured = /^captured-[a-f0-9-]{36}$/
setSink({
  record: async ({ timestamp, id, ...event }) => {
    assert.equal(new Date(timestamp).toISOString(), timestamp)
    assert.match(id, /^[a-f0-9-]{36}$/)
    if (event.type === 'webhook' && event.status === 'captured')
      assert.equal(event.result[0].webhookId, 'captured-' + id)
    events.push(event)
  },
})
const delivery = {
  webhookId: 'hook',
  deliveryId: 'delivery',
  success: true,
  status: 202,
  duration: 3,
}
const real = {
  register: (url, events, options) => ({
    id: 'hook',
    url,
    events,
    secret: options.secret,
    active: true,
    createdAt: new Date(),
  }),
  unregister: (id) => rows.push(id),
  list: () => [],
  getDeliveryLog: (id, opts) => {
    rows.push([id, opts])
    return []
  },
  retry: (id) => ({ ...delivery, deliveryId: id }),
  dispatch: (event) => {
    if (event === 'fail') throw Error('rejected')
    return [delivery]
  },
}
for (const p of [webhook(), webhook(real)]) {
  const { createdAt, ...registration } = await p.register('https://example.invalid', ['ok'], {
    secret: 'abc',
  })
  assert.ok(createdAt instanceof Date)
  rows.push(registration)
  await p.unregister('hook')
  rows.push(
    await p.list(),
    await p.getDeliveryLog('hook', { limit: 5, offset: 2 }),
    await p.retry('again'),
  )
  for (const event of ['ok', 'fail'])
    try {
      rows.push(await p.dispatch(event, { x: 2 }))
    } catch (e) {
      rows.push(e.message)
    }
}
const fixture = {
  configure: (config) => rows.push(config.email),
  getPublicKey: () => 'pub',
  fetchPublicKey: () => 'fetched',
  generateVapidKeys: () => ({ publicKey: 'pub', privateKey: 'example' }),
  send: (s) => {
    if (s.endpoint === 'fail') throw Error('rejected')
    return { statusCode: 202, headers: {}, body: 'ok' }
  },
}
for (const p of [push(), push(fixture)]) {
  p.configure({ email: 'mail' })
  rows.push(p.getPublicKey(), await p.fetchPublicKey())
  try {
    rows.push(p.generateVapidKeys())
  } catch (e) {
    rows.push(e.message)
  }
  const subs = ['a', 'fail', 'b'].map((endpoint) => ({
    endpoint,
    keys: { auth: 'auth', p256dh: 'key' },
  }))
  const payload = { title: 'Hello', options: { badge: 'icon' } }
  rows.push(await p.send(subs[0], payload))
  for (const row of await p.sendMany(subs, payload, { ttl: 42, urgency: 'low', topic: 'news' }))
    rows.push([row.subscription, row.result ?? row.error.message])
}
console.log(
  JSON.stringify({ rows, events }, (_, v) =>
    typeof v === 'string' && captured.test(v) ? 'captured' : v,
  ),
)
