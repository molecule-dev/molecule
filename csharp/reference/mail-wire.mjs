import http from 'node:http'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import assert from 'node:assert/strict'
const requests = []
const server = http.createServer(async (req, res) => {
  const raw = await text(req)
  const grid = req.url === '/v3/mail/send'
  const data = grid
    ? JSON.parse(raw)
    : Object.fromEntries(
        (
          await new Response(raw, {
            headers: { 'content-type': req.headers['content-type'] },
          }).formData()
        ).entries(),
      )
  requests.push([req.url, req.headers.authorization.split(' ')[0], data])
  res.writeHead(grid ? 202 : 200, { 'content-type': 'application/json', 'x-message-id': 'id-123' })
  res.end(JSON.stringify({ id: '<id-123@example.invalid>', message: 'Queued' }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const host = 'http://127.0.0.1:' + server.address().port
Object.assign(process.env, {
  SENDGRID_BASE_URL: host,
  MAILGUN_API_HOST: host,
  SENDGRID_API_KEY: ['SG', 'fixture', 'local'].join('.'),
  MAILGUN_API_KEY: 'local',
  MAILGUN_DOMAIN: 'example.invalid',
  MAILGUN_TEST_MODE: 'true',
  SENDGRID_TEST_MODE: 'true',
  NO_PROXY: '127.0.0.1',
})
try {
  const results = []
  for (const key of ['sendgrid', 'mailgun']) {
    const { sendMail } = await import('@molecule/api-emails-' + key)
    const msg = {
      from: 'dev@example.invalid',
      to: ['one@example.invalid', { address: 'two@example.invalid', name: 'Two' }],
      cc: 'cc@example.invalid',
      bcc: 'bcc@example.invalid',
      replyTo: 'reply@example.invalid',
      subject: 'Hello',
      text: 'Hi',
      html: '<b>hi</b>',
    }
    for (const delta of [
      { subject: 'a\nb' },
      { from: 'a\rb' },
      ...(key === 'sendgrid' ? [{ text: '', html: '' }] : []),
    ])
      await assert.rejects(sendMail({ ...msg, ...delta }), (e) => {
        results.push(e.message)
        return true
      })
    if (key === 'sendgrid')
      msg.attachments = [
        { filename: 'note.txt', content: 'hi', contentType: 'text/plain', cid: 'note' },
      ]
    results.push(await sendMail(msg))
  }
  assert.equal(requests.length, 2)
  console.log(JSON.stringify({ requests, results }))
} finally {
  server.close()
}
