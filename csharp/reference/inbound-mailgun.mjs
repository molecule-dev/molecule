import { text as readStdin } from 'node:stream/consumers'
import { provider } from '@molecule/api-emails-inbound-mailgun'
import { setTransport } from '@molecule/api-emails'
import { createHmac } from 'node:crypto'
const key = await readStdin(process.stdin)
process.env.MAILGUN_WEBHOOK_SIGNING_KEY = key
delete process.env.MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS
Date.now = () => 1800000015000
const signatures = [],
  cases = []
for (const offset of [-301, -300, 0, 300, 301]) {
  const timestamp = String(Date.now() / 1000 + offset),
    token = 'demo'
  const signature = createHmac('sha256', key)
    .update(timestamp + token)
    .digest('hex')
  for (const value of [
    signature,
    signature.toUpperCase(),
    '',
    'xx'.repeat(32),
    signature.slice(1),
  ]) {
    const body = new URLSearchParams({ timestamp, token, signature: value }).toString()
    signatures.push([body, await provider.verifySignature({}, body)])
  }
}
let message
setTransport({
  sendMail: async (mail) => {
    message = mail
    return { messageId: 'reply-id' }
  },
})
const fields = {
  From: 'Case <sender@example.org>',
  Subject: 'Hi',
  To: '"Dev, Ops" <dev@example.org>, other@example.org',
  Cc: 'cc@example.org',
  References: '<first> second',
  'In-Reply-To': '<second>',
  'Message-Id': '<message>',
  'message-headers': JSON.stringify([
    ['Date', 'date1'],
    ['DATE', 'date2'],
    ['X-Key', 'one'],
    ['x-key', 'two'],
    ['x-Key', 'three'],
  ]),
  'body-plain': '',
  'body-html': '<i>text</i>',
  'attachment-count': '4',
  'attachment-1': JSON.stringify({
    name: 'one',
    size: 4,
    content: 'AQIDBA==',
    'content-type': 'text/plain',
    'content-id': 'part',
  }),
  'attachment-2': 'not json',
  'attachment-3': '{}',
}
for (const form of [
  fields,
  { ...fields, 'Message-Id': '', 'attachment-count': '0' },
  { sender: 'from@example.org', recipient: 'service@example.org', 'message-headers': '[bad' },
  {},
]) {
  const body =
    new URLSearchParams({ ...form, timestamp: '1800000015' }).toString() + '&Subject=second'
  const email = await provider.parseWebhookPayload({}, body)
  for (const reply of [
    { textBody: 'test' },
    {
      subject: 'Override',
      from: 'app@example.org',
      headers: { References: 'mine' },
      htmlBody: '<b>hi</b>',
      attachments: [
        { name: 'file', contentBase64: 'AQID', contentType: 'text/plain', contentId: 'one' },
      ],
    },
  ]) {
    message = undefined
    let outcome
    try {
      outcome = { result: await provider.replyTo(email, reply) }
    } catch (e) {
      outcome = { error: e.message }
    }
    cases.push({ body, email, reply, outcome, message })
  }
}
console.log(JSON.stringify({ signatures, cases, supportsReply: provider.supportsReply() }))
