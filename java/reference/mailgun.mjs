import { createServer } from 'node:http'
import { once } from 'node:events'
import { strict as assert } from 'node:assert'
const rows = []
let request
const server = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('api:fixture').toString('base64'))
  const bytes = []
  for await (const chunk of req) bytes.push(chunk)
  const form = await new Response(Buffer.concat(bytes), {
    headers: { 'content-type': req.headers['content-type'] },
  }).formData()
  const values = {}
  for (const [key, value] of form)
    values[key] =
      typeof value === 'string'
        ? value
        : { filename: value.name, contentType: value.type, content: await value.text() }
  request = { path: req.url, method: req.method, values }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id: '<fixture@example.test>', message: 'Queued' }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  process.env.MAILGUN_API_HOST = 'http://127.0.0.1:' + server.address().port
  process.env.MAILGUN_API_KEY = 'fixture'
  process.env.MAILGUN_DOMAIN = process.argv[2]
  process.env.NO_PROXY = '127.0.0.1'
  const { sendMail } = await import('@molecule/api-emails-mailgun')
  for (let i = 0; i < 24; i++) {
    process.env.MAILGUN_TEST_MODE = String(i % 2 === 0)
    const person = (n) => ({
      address: 'user' + n + '@example.test',
      name: n % 2 ? 'Test ' + n : undefined,
    })
    const message = {
      from: person(i),
      to: [person(i + 1), person(i + 2)],
      cc: i % 2 ? [person(i + 3)] : undefined,
      bcc: i % 3 ? [person(i + 4)] : undefined,
      replyTo: i % 5 ? person(i + 5) : undefined,
      subject: 'Title ' + i,
      text: 'Hi ' + i,
      html: i % 2 ? '<p>Hello</p>' : undefined,
      attachments:
        i % 4
          ? [
              {
                filename: 'data.txt',
                content: '你好 ' + i,
                contentType: 'text/plain',
                cid: i % 2 ? 'inline' : undefined,
              },
            ]
          : undefined,
    }
    request = null
    let result
    try {
      result = await sendMail(message)
    } catch (e) {
      throw new Error(
        'Loopback Mailgun request failed: ' + e.constructor.name + ' ' + e.message.slice(0, 120),
      )
    }
    assert.ok(request)
    rows.push({ request, result, message })
  }
  process.stdout.write(JSON.stringify(rows))
} finally {
  server.close()
}
