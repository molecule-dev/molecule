import { createHmac } from 'node:crypto'
import { provider } from '@molecule/api-emails-inbound-mailgun'
import { setTransport } from '@molecule/api-emails'
process.env.MAILGUN_WEBHOOK_SIGNING_KEY = 'fixture'
process.env.MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS = '300'
const now = 1800000000
Date.now = () => now * 1000
let sent
setTransport({
  async sendMail(msg) {
    sent = msg
    return { messageId: 'delivery' }
  },
})
const rows = []
for (let i = 0; i < 144; i++) {
  const timestamp = String(now + [0, 299, 300, 301, -300, -305][i % 6])
  const token = 'test-' + i
  const signature = createHmac('sha256', 'fixture')
    .update(timestamp + token)
    .digest('hex')
  const fields = {
    timestamp,
    token,
    signature: i % 2 ? signature.toUpperCase() : signature,
    sender: 'person@example.test',
    subject: 'Day ' + i,
    recipient: '"Day, May" <may@example.test>, support@example.test',
    cc: 'x@example.test,, ',
    'message-headers':
      i % 7
        ? JSON.stringify([
            ['Date', 'Day ' + i],
            ['Date', 'Day ' + (i + 1)],
            ['X-Demo', 'demo'],
            null,
            ['bad', 3],
          ])
        : 'bad',
    'body-html': '<b>hi</b>',
    'body-plain': 'Test\n' + i,
    'attachment-count': '4',
    'attachment-1': JSON.stringify({
      name: 'name.txt',
      content: 'SGk=',
      'content-type': 'text/plain',
      size: 2,
      'content-id': 'cid',
    }),
    'attachment-2': '[3]',
    'attachment-3': '{}',
    'attachment-4': 'invalid',
  }
  if (i % 3) {
    fields['Message-Id'] = ' <id' + i + '@example.test> '
    fields.References = '<a> <b> c'
    fields['In-Reply-To'] = '<abc>'
  }
  if (i % 5 === 1) fields.To = 'simple@example.test'
  const form = new URLSearchParams(fields).toString() + '&subject=ignored'
  const email = await provider.parseWebhookPayload({}, i % 2 ? form : fields)
  const reply = {
    textBody: 'Response',
    htmlBody: i % 2 ? '<p>Response</p>' : undefined,
    attachments: i % 4 ? [email.attachments[0]] : undefined,
    headers: i % 6 ? { 'X-Delivery': String(i) } : undefined,
  }
  const result = await provider.replyTo(email, reply)
  if (sent.attachments) for (const a of sent.attachments) a.content = a.content.toString('base64')
  const signatures = []
  for (const payload of [
    form,
    form.replace('token=test', 'token=invalid'),
    form.replace('signature=', 'signature=0'),
    '',
    new URLSearchParams({ ...fields, signature: 'invalid' }).toString(),
  ]) {
    signatures.push({ payload, valid: await provider.verifySignature({}, Buffer.from(payload)) })
  }
  rows.push({ fields: i % 2 ? form : fields, email, signatures, sent, reply, result })
}
process.stdout.write(JSON.stringify({ now, rows, supported: provider.supportsReply() }))
