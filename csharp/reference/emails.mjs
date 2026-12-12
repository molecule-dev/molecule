import assert from 'node:assert/strict'
import { bond, validateBonds } from '@molecule/api-bond'
import { setSink } from '@molecule/api-activity'
import * as emails from '@molecule/api-emails'
import { createEmailCaptureProvider, provider } from '@molecule/api-emails-capture'
const message = {
  from: 'dev@example.invalid',
  to: ['one@example.invalid', { address: 'two@example.invalid', name: 'Two' }],
  subject: 'Hello',
  html: '<b>hi</b>',
}
const values = [emails.hasTransport()]
assert.throws(validateBonds)
for (const operation of [emails.getTransport, () => emails.sendMail(message)]) {
  await assert.rejects(
    async () => operation(),
    (err) => {
      values.push(err.message)
      return true
    },
  )
}
const failures = []
bond('analytics', { track: async (e) => failures.push(e) })
const events = []
setSink({ record: async (event) => events.push(event) })
emails.setTransport(provider)
assert.equal(emails.getTransport(), provider)
validateBonds()
values.push(emails.hasTransport())
const captured = await emails.sendMail(message)
assert.equal(captured.messageId, 'captured-' + events[0].id)
values.push(captured.accepted, captured.rejected)
const sent = {
  accepted: ['one@example.invalid'],
  rejected: ['two@example.invalid'],
  messageId: '123',
}
const transport = createEmailCaptureProvider({
  sendMail: async (m) => {
    assert.equal(m, message)
    return sent
  },
})
emails.setTransport(transport)
assert.equal(await emails.sendMail(message), sent)
assert.equal(events[1].result, sent)
const error = new Error('sensitive delivery detail')
const failing = createEmailCaptureProvider({
  sendMail: async () => {
    throw error
  },
})
await assert.rejects(failing.sendMail(message), (e) => e === error)
for (const e of events) {
  assert.equal(e.payload, message)
  assert.ok(e.timestamp.endsWith('Z'))
  assert.match(e.id, /^[a-f0-9-]{36}$/)
  values.push([e.type, e.status, e.recipient, e.summary])
}
values.push(events[2].result)
setSink({
  record: async () => {
    throw new Error('sensitive sink detail')
  },
})
for (let i = 0; i < 2; i++) {
  assert.equal(await transport.sendMail(message), sent)
  await assert.rejects(failing.sendMail(message), (e) => e === error)
}
values.push(failures)
console.log(JSON.stringify(values))
