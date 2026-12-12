import { setupActivityCapture } from '@molecule/api-activity-capture'
import { bond, get } from '@molecule/api-bond'
import { createChannelCaptureProvider as capture } from '@molecule/api-channel-capture'
import assert from 'node:assert/strict'
import { setSink } from '@molecule/api-activity'
const rows = [],
  events = []
const real = {
  name: 'fixture',
  sendMessage(to, msg) {
    if (to === 'bad') throw Error('offline')
    return { messageId: 'sent', deliveredAt: new Date() }
  },
  parseInbound(payload) {
    return { from: 'one', channel: this.name, payload, receivedAt: new Date() }
  },
  listSupportedFeatures() {
    return { text: true, buttons: false, threads: false, attachments: true, signedWebhooks: true }
  },
  verifyWebhookSignature(h) {
    return h.test === 'true'
  },
}
const msg = { kind: 'text', text: 'Hi', thread_id: 'tid' }
setSink({
  record: async (event) => {
    assert.match(event.id, /^[a-f0-9-]{36}$/)
    if (event.status === 'captured') assert.equal(event.result.messageId, 'captured-' + event.id)
    events.push([
      event.status,
      event.recipient,
      event.summary,
      event.payload,
      event.result.error ?? null,
    ])
  },
})
for (const c of [capture(), capture(real)]) {
  const { receivedAt, ...inbound } = c.parseInbound('msg')
  assert.ok(receivedAt instanceof Date)
  rows.push(
    c.name,
    inbound,
    c.listSupportedFeatures(),
    c.verifyWebhookSignature({ test: 'true' }, ''),
    c.verifyWebhookSignature({}, ''),
  )
  for (const to of ['ok', 'bad'])
    try {
      const r = await c.sendMessage(to, msg)
      assert.ok(r.deliveredAt instanceof Date)
      rows.push(r.messageId.replace(/^captured-[a-f0-9-]{36}$/, 'captured'))
    } catch (e) {
      rows.push(e.message)
    }
}
process.env.MOLECULE_VAULT_TOKEN = 'fixture'
process.env.MOLECULE_APP_ID = 'example'
const keys = ['channel', 'sms', 'email', 'webhook', 'push-notifications']
for (const mode of ['off', 'capture', 'tee']) {
  process.env.MOLECULE_ACTIVITY_URL = mode === 'off' ? '' : process.argv[2]
  process.env.MOLECULE_ACTIVITY_MODE = mode
  for (const key of keys) bond(key, real)
  await setupActivityCapture()
  rows.push(
    keys.map((key) => get(key) === real),
    get('channel').name,
  )
  await get('channel').sendMessage('ok', msg)
}
console.log(JSON.stringify({ rows, events }))
