import * as sg from '@molecule/api-emails-sendgrid'
import * as resend from '@molecule/api-emails-resend'
import sgMail from '@sendgrid/mail'
const plain = {
  from: 'sender@example.org',
  to: 'reader@example.org',
  subject: 'plain message',
  text: 'Hi',
}
const full = {
  from: { name: 'Alice Brown', address: 'a@example.org' },
  to: ['user@example.org', { name: 'R. Fox, PhD', address: 'r@example.org' }],
  cc: 'cc@example.org',
  bcc: ['bcc@example.org'],
  replyTo: { address: 'admin@example.org', name: 'Admin' },
  subject: 'Hello 🎶',
  html: '<b>Hi</b>',
  text: 'Hi',
  attachments: [
    { filename: 'note.txt', content: 'hi! 👋', contentType: 'text/plain' },
    { filename: 'icon.png', content: 'AP8=', encoding: 'base64', cid: 'icon-id' },
    { filename: 'doc', content: 'ca11', encoding: 'hex' },
  ],
}
const cases = [
  plain,
  full,
  { ...full, text: '' },
  { ...plain, from: undefined },
  { ...plain, subject: 'bad\r\nheader' },
  { ...plain, to: 'user\n@example.org' },
  { ...plain, cc: 'bad\n' },
  { ...plain, text: '' },
  { ...plain, from: { name: 'Ö \"A\"\nB', address: 'abc@example.org' } },
  { ...plain, attachments: [{ filename: 'file', content: {} }] },
]
const results = {}
process.env.RESEND_FROM = ' default@example.org '
process.env.RESEND_BASE_URL = 'https://resend.invalid///'
process.env.SENDGRID_BASE_URL = 'https://sendgrid.invalid'
process.env.SENDGRID_API_KEY = 'SG.fixture'
process.env.RESEND_API_KEY = 'fixture'
for (const [name, provider] of Object.entries({ sendgrid: sg, resend })) {
  const samples = []
  process.env.RESEND_FROM = ' default@example.org '
  for (const [index, source] of [...cases, plain, plain, plain, plain].entries()) {
    const message = { ...source }
    if (name === 'sendgrid' && !message.from) continue
    const status = index === cases.length ? 422 : index === cases.length + 1 ? 502 : 202
    const test = index === 1
    process.env.SENDGRID_TEST_MODE = String(test)
    const sample = { message, test, status }
    if (index === cases.length + 2) {
      delete process.env.RESEND_FROM
      if (name === 'resend') delete message.from
    }
    if (index === cases.length + 3) {
      delete process.env[name.toUpperCase() + '_API_KEY']
    }
    globalThis.fetch = async (url, { method, headers, body, redirect }) => {
      sample.call = { url, method, headers, body: JSON.parse(body), redirect }
      return new Response(
        status === 422
          ? '{"name":"validation","message":"bad payload","statusCode":422}'
          : status === 502
            ? 'bad gateway'
            : '{"id":"receipt"}',
        { status },
      )
    }
    sgMail.client.request = async ({ url, method, body }) => {
      sample.call = {
        url: sgMail.client.defaultRequest.baseUrl + url,
        method,
        body,
        redirect: sgMail.client.defaultRequest.maxRedirects,
      }
      if (status >= 400) throw Object.assign(Error('rejected'), { code: status })
      return [{ statusCode: status, headers: { 'x-message-id': 'receipt' } }]
    }
    try {
      sample.value = await provider.sendMail(message)
    } catch (e) {
      sample.error = { message: e.message, status: e.status, code: e.code, errorKey: e.errorKey }
    }
    samples.push(sample)
  }
  results[name] = samples
}
console.log(JSON.stringify(results))
