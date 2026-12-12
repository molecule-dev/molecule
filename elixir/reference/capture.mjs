import { createSMSCaptureProvider } from '@molecule/api-sms-capture'
import { createChannelCaptureProvider } from '@molecule/api-channel-capture'
import { createEmailCaptureProvider } from '@molecule/api-emails-capture'
import { setSink } from '@molecule/api-activity'
import assert from 'node:assert/strict'
const events = []
setSink({ record: async (event) => events.push(event) })
const real = {
  name: 'fixture',
  async sendMail(m) {
    if (m.subject === 'bad') throw Error('sensitive failure')
    return { accepted: ['x'], rejected: [] }
  },
  async send(to) {
    if (to === 'bad') throw Error('offline')
    return { id: 'delivered', to, status: to === 'fail' ? 'failed' : 'sent' }
  },
  async getStatus(id) {
    return { id, status: 'delivered' }
  },
  async sendMessage(to, m) {
    if (m.text === 'bad') throw Error('offline')
    return { messageId: 'sent' }
  },
  verifyWebhookSignature: () => true,
  parseInbound: (payload) => ({ payload }),
  listSupportedFeatures: () => ({ text: true }),
}
const out = {}
for (const [name, create] of Object.entries({
  sms: createSMSCaptureProvider,
  channel: createChannelCaptureProvider,
  emails: createEmailCaptureProvider,
})) {
  const rows = []
  for (const provider of [undefined, real]) {
    const p = create(provider)
    let result
    if (name === 'sms') {
      result = [
        await p.sendBulk([
          { to: 'one', message: 'Hi', options: { from: 'me' } },
          { to: 'fail', message: 'Bye' },
          { to: 'bad', message: 'No' },
        ]),
        await p.getStatus('sample'),
      ]
    } else if (name === 'channel') {
      result = [
        p.name,
        await p.sendMessage('one', { text: 'Hi' }),
        p.verifyWebhookSignature({}, 'body'),
        p.parseInbound({ v: 1 }),
        p.listSupportedFeatures(),
      ]
      if (provider) await assert.rejects(p.sendMessage('one', { text: 'bad' }), /offline/)
    } else {
      result = await p.sendMail({ subject: 'Hi', to: [{ address: 'x' }, 'y'], text: 'test' })
      if (provider)
        await assert.rejects(p.sendMail({ subject: 'bad', to: 'x' }), /sensitive failure/)
    }
    for (const e of events) {
      assert.match(e.id, /^[a-f0-9-]{36}$/)
      assert.equal(new Date(e.timestamp).toISOString(), e.timestamp)
      if (!provider) assert.equal(e.result.id ?? e.result.messageId, 'captured-' + e.id)
    }
    rows.push({ result, events: events.splice(0) })
  }
  out[name] = JSON.parse(
    JSON.stringify(rows)
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID')
      .replace(/\d{4}-\d\d-\d\dT[0-9:.]+Z/g, 'TIME'),
  )
}
console.log(JSON.stringify(out))
