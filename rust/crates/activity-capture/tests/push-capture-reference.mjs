import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const entry = pathToFileURL(process.env.MOLECULE_TEST_PUSH_CAPTURE_JS_MODULE)
const { createPushCaptureProvider } = await import(entry)
const { setSink } = await import(new URL('../../api-activity/dist/index.js', entry))
const events = []
setSink({
  async record(event) {
    const { payload, result, recipient, ...publicEvent } = event
    assert.match(publicEvent.id, /^[a-f0-9-]{36}$/)
    assert.ok(Number.isFinite(Date.parse(publicEvent.timestamp)))
    const origin = new URL(recipient).origin
    events.push({
      type: publicEvent.type,
      status: publicEvent.status,
      recipient: origin,
      summary: publicEvent.summary,
      payload: { ...payload, subscription: { endpoint: origin } },
      result: publicEvent.status === 'sent' ? { statusCode: result.statusCode } : result,
    })
    throw new Error('rust-capture-sink-unavailable')
  },
})

const configured = []
const calls = []
const response = {
  statusCode: 201,
  headers: { location: 'rust-capability-url' },
  body: 'rust-response-fixture',
}
const capture = createPushCaptureProvider({
  configure(config) {
    configured.push(config?.email ?? null)
  },
  getPublicKey() {
    return 'rust-vapid-public'
  },
  async fetchPublicKey() {
    return 'rust-hosted-public-key'
  },
  generateVapidKeys() {
    return { publicKey: 'rust-vapid-public', privateKey: 'rust-vapid-placeholder' }
  },
  async send(subscription, payload, options) {
    calls.push({ endpoint: subscription.endpoint, payload, options })
    if (subscription.endpoint.endsWith('/rust-gone'))
      throw new Error('push service rejected notification (410)')
    return response
  },
})
capture.configure({
  email: 'rust-config@example.test',
  publicKey: 'rust-vapid-public',
  privateKey: 'rust-vapid-placeholder',
})
capture.configure()
const keys = capture.generateVapidKeys()
assert.ok(keys.privateKey === 'rust-vapid-placeholder')
const payload = { title: 'rust-message-fixture', options: { body: 'rust-push-content' } }
const options = { ttl: 0, urgency: 'high', topic: 'rust-topic' }
const subscriptions = ['rust-gone', 'rust-private-endpoint'].map((id) => ({
  endpoint: `https://push.example.test/${id}`,
  keys: { p256dh: 'rust-agreement-fixture', auth: 'rust-auth-fixture' },
}))
const receipts = (await capture.sendMany(subscriptions, payload, options)).map(
  ({ subscription, result, error }) => ({
    endpoint: subscription.endpoint,
    result: result ?? { error: error.message },
  }),
)
const interceptor = createPushCaptureProvider()
assert.throws(() => interceptor.generateVapidKeys(), /cannot generate VAPID keys/)
const synthetic = await interceptor.send(subscriptions[0], payload)
process.stdout.write(
  JSON.stringify({
    configured,
    calls,
    receipts,
    synthetic,
    events,
    publicKey: capture.getPublicKey(),
    hostedKey: await capture.fetchPublicKey(),
    generatedKey: keys.publicKey,
  }),
)
