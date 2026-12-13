import http from 'node:http'
import { sendMail as sg } from '@molecule/api-emails-sendgrid'
import { sendMail as mg } from '@molecule/api-emails-mailgun'
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete process.env[k]
let row
const server = http.createServer(async (req, res) => {
  const bytes = []
  for await (const chunk of req) bytes.push(chunk)
  const data = Buffer.concat(bytes)
  let body
  const type = req.headers['content-type']
  if (type.includes('json')) body = JSON.parse(data)
  else {
    const form = await new Response(data, { headers: { 'content-type': type } }).formData()
    body = []
    for (const [key, v] of form.entries())
      body.push([
        key,
        typeof v === 'string'
          ? v
          : {
              name: v.name,
              type: v.type,
              data: Buffer.from(await v.arrayBuffer()).toString('base64'),
            },
      ])
  }
  row.request = { path: req.url, method: req.method, body }
  const status = row.status
  res.writeHead(status, { 'content-type': 'application/json', 'x-message-id': 'sent' })
  res.end(
    JSON.stringify(
      status >= 300
        ? {
            message: row.testMode ? 'sandbox recipients denied' : 'Denied',
            errors: [{ message: 'Denied' }],
          }
        : { id: 'sent', message: 'Queued' },
    ),
  )
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const host = 'http://127.0.0.1:' + server.address().port
Object.assign(process.env, {
  SENDGRID_BASE_URL: host,
  SENDGRID_API_KEY: 'SG.fixture',
  MAILGUN_API_HOST: host,
  MAILGUN_API_KEY: 'fixture',
  MAILGUN_DOMAIN: 'example.test',
})
const base = { from: 'a@example.test', to: 'b@example.test', subject: 'Fixture', text: 'Hi' }
const rich = {
  from: { name: 'Alice', address: 'a@example.test' },
  to: ['b@example.test', { name: 'Bob', address: 'c@example.test' }],
  cc: 'cc@example.test',
  bcc: ['bcc@example.test'],
  replyTo: { address: 'reply@example.test', name: 'Reply' },
  html: '<b>Hi</b>',
}
const attachments = [
  { filename: 'note.txt', content: 'hi', contentType: 'text/plain' },
  {
    filename: 'icon.png',
    content: 'YQ==',
    encoding: 'base64',
    cid: 'logo',
    contentType: 'image/png',
  },
]
const rows = []
try {
  for (const [kind, send] of [
    ['sendgrid', sg],
    ['mailgun', mg],
  ]) {
    const key = kind.toUpperCase() + '_API_KEY'
    const saved = process.env[key]
    delete process.env[key]
    row = { kind, message: base, testMode: false, missing: true }
    try {
      row.value = await send(base)
    } catch (e) {
      row.error = { message: e.message, statusCode: e.statusCode, errorKey: e.errorKey }
    }
    rows.push(row)
    process.env[key] = saved
    for (const [extra, testMode = false, status = kind === 'sendgrid' ? 202 : 200] of [
      [{}],
      [rich],
      [{ ...rich, text: null }, true],
      [{ attachments }],
      [{ text: null }],
      [{ subject: 'a\nb' }],
      [{ to: 'a\rb' }],
      [{ cc: 'a\nb' }],
      [{ replyTo: 'a\nb' }],
      [{}, false, 400],
      [{}, false, 403],
      [{}, false, 429],
      [{}, false, 500],
      [{}, true, 403],
      [
        {
          from: { name: 'Alice Smith', address: 'a@example.test' },
          to: { name: 'Doe, Sam', address: 's@example.test' },
        },
      ],
    ]) {
      process.env[kind.toUpperCase() + '_TEST_MODE'] = String(testMode)
      row = { kind, message: { ...base, ...extra }, testMode, status }
      try {
        row.value = await send(row.message)
      } catch (e) {
        row.error = { message: e.message, status: e.code || e.status }
      }
      rows.push(row)
    }
  }
  console.log(JSON.stringify(rows))
} finally {
  server.closeAllConnections()
  server.close()
}
