import * as sms from '@molecule/api-sms'
import { createSMSCaptureProvider } from '@molecule/api-sms-capture'
import { createEmailCaptureProvider } from '@molecule/api-emails-capture'
import { setSink } from '@molecule/api-activity'
import { setProvider } from '@molecule/api-analytics'
import { strict as assert } from 'node:assert'
const rows = [sms.hasProvider()]
try {
  sms.getProvider()
} catch (e) {
  rows.push(e.message)
}
const events = []
setProvider({
  track: (event) => rows.push([event.name, event.properties.operation, event.properties.errorName]),
})
setSink({
  record: async (event) => {
    assert.match(event.id, /^[a-f0-9-]{36}$/)
    assert.ok(Number.isFinite(Date.parse(event.timestamp)))
    if (event.status === 'captured')
      assert.equal(event.result.id ?? event.result.messageId, 'captured-' + event.id)
    events.push([
      event.type,
      event.status,
      event.recipient,
      event.summary,
      event.payload.message ?? event.payload.subject,
      event.result.error ?? null,
    ])
  },
})
const sink = createSMSCaptureProvider()
sms.setProvider(sink)
rows.push(sms.hasProvider(), sms.getProvider() === sink)
const first = await sms.send('a', 'hello')
rows.push(first.status, first.to, (await sms.getStatus(first.id)).status)
sms.setProvider(
  createSMSCaptureProvider({
    send: async (to, message) => {
      if (to === 'b') throw Error('offline')
      return { id: to, status: to === 'c' ? 'failed' : 'delivered', to }
    },
    getStatus: async (id) => ({ id, status: 'delivered' }),
  }),
)
rows.push(
  await sms.sendBulk(['a', 'b', 'c'].map((to) => ({ to, message: 'bulk' }))),
  (await sms.getStatus('a')).status,
)
const message = {
  to: ['a@example.invalid', { address: 'b@example.invalid' }],
  subject: 'subject',
  text: 'hello',
}
const mail = await createEmailCaptureProvider().sendMail(message)
rows.push(mail.accepted, mail.rejected)
await createEmailCaptureProvider({ sendMail: async () => ({ messageId: 'sent' }) }).sendMail(
  message,
)
try {
  await createEmailCaptureProvider({
    sendMail: async () => {
      throw Error('private')
    },
  }).sendMail(message)
} catch (e) {
  rows.push(e.message)
}
setSink({
  record: async () => {
    throw Error('sink offline')
  },
})
await createEmailCaptureProvider().sendMail(message)
console.log(JSON.stringify({ rows, events }))
