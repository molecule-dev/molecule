import { sendMail } from '@molecule/api-emails-resend'
process.env.RESEND_BASE_URL = 'https://fixture.invalid///'
const basic = { from: 'me@example.test', to: 'them@example.test', subject: 'subject', text: 'Hi' }
const rich = {
  ...basic,
  from: { name: 'Example, "A"\r\n News', address: basic.from },
  to: [basic.to, { address: 'test@example.test', name: 'A Person' }],
  cc: 'cc@example.test',
  bcc: [{ address: 'bcc@example.test' }],
  replyTo: { address: 'reply@example.test', name: 'Éditeur' },
  html: '<b>hi</b>',
  attachments: [
    { filename: 'notes', content: 'hi🌏', cid: 'inline', contentType: 'text/plain' },
    { filename: 'binary', content: '00ff', encoding: 'hex' },
    { filename: 'b64', encoding: 'base64', content: '+/8=' },
  ],
}
const rows = []
for (const [
  message,
  status = 200,
  body = { id: 'message-1' },
  key = 'test',
  from = 'fallback@example.test',
] of [
  [basic],
  [rich],
  [{ ...rich, from: '' }],
  [basic, 201, {}],
  [basic, 400, { name: 'validation_error', message: 'invalid', statusCode: 400 }],
  [basic, 503, 'unavailable'],
  [basic, 500, ''],
  [basic, 429, { message: 'quota' }],
  [{ ...basic, to: 'one\ntwo' }],
  [{ ...basic, subject: 'bad\r\nsubject' }],
  [{ ...basic, attachments: [{ content: {}, filename: 'no' }] }],
  [basic, 200, {}, ''],
  [{ ...basic, from: '' }, 200, {}, 'test', ''],
]) {
  process.env.RESEND_API_KEY = key
  process.env.RESEND_FROM = from
  const row = { message, status, body, key, from }
  globalThis.fetch = async (url, options) => {
    row.request = {
      url,
      auth: options.headers.Authorization,
      method: options.method,
      body: JSON.parse(options.body),
      redirect: options.redirect,
    }
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }
  try {
    row.value = await sendMail(message)
  } catch (e) {
    row.error = { message: e.message, status: e.status, code: e.code, body: e.body }
  }
  rows.push(row)
}
console.log(JSON.stringify(rows))
