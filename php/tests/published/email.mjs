import { createServer } from 'node:http'
import { once } from 'node:events'
const kind = process.argv[2]
const requests = []
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  let data
  if (kind === 'sendgrid') data = JSON.parse(body)
  else {
    const form = await new Response(body, {
      headers: { 'content-type': req.headers['content-type'] },
    }).formData()
    data = {}
    for (const [k, v] of form.entries()) {
      const value = typeof v === 'string' ? v : { name: v.name, content: await v.text() }
      ;(data[k] ??= []).push(value)
    }
  }
  requests.push({ path: req.url, method: req.method, data })
  if (kind === 'sendgrid') res.writeHead(202, { 'x-message-id': 'example-id' }).end()
  else
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ id: 'mail-id', message: 'queued' }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const base = 'http://127.0.0.1:' + server.address().port
  Object.assign(process.env, {
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
    MAILGUN_API_HOST: base,
    MAILGUN_TEST_MODE: 'true',
    MAILGUN_DOMAIN: 'example.test',
    MAILGUN_API_KEY: 'example',
    SENDGRID_TEST_MODE: 'true',
    SENDGRID_API_KEY: 'SG.' + 'example',
    SENDGRID_BASE_URL: base,
  })
  const { provider } = await import('@molecule/api-emails-' + kind)
  const message = {
    subject: 'Status',
    from: 'sender@example.test',
    to: [{ address: 'to@example.test', name: 'Alice' }, 'other@example.test'],
    cc: 'cc@example.test',
    bcc: 'bcc@example.test',
    text: 'Hi',
    html: '<b>Hi</b>',
    replyTo: 'reply@example.test',
    attachments: [
      { filename: 'note.txt', content: 'SGk=', encoding: 'base64', contentType: 'text/plain' },
      { filename: 'icon.png', content: 'image', contentType: 'image/png', cid: 'icon' },
    ],
  }
  const result = await provider.sendMail(message)
  const failures = []
  for (const changes of [{ subject: 'a\r\nb' }, { to: 'a\nb' }]) {
    try {
      await provider.sendMail({ ...message, ...changes })
      throw new Error('invalid mail accepted')
    } catch (e) {
      failures.push({ changes, error: e.message })
    }
  }
  console.log(JSON.stringify({ requests, message, result, failures }))
} finally {
  server.close()
  server.closeAllConnections()
}
