import { randomBytes } from 'node:crypto'
import { strict as assert } from 'node:assert'
const origin = process.argv[2]
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
process.env.SENDGRID_API_KEY = 'SG.' + randomBytes(24).toString('hex')
process.env.RESEND_API_KEY = 'fixture'
process.env.RESEND_FROM = 'fallback@example.test'
process.env.SENDGRID_BASE_URL = origin
process.env.RESEND_BASE_URL = origin
process.env.NO_PROXY = '127.0.0.1'
const { sendMail: resend } = await import('@molecule/api-emails-resend')
const { sendMail: sendgrid } = await import('@molecule/api-emails-sendgrid')
const rows = []
for (const [name, send] of Object.entries({ sendgrid, resend })) {
  for (let i = 0; i < 48; i++) {
    const sandbox = i % 2 === 0
    process.env.SENDGRID_TEST_MODE = String(sandbox)
    const person = (n) => ({
      address: 'user' + n + '@example.test',
      name: ['Alex', 'Téo', 'T. Fox', 'Day, May', 'x "y"', undefined][n % 6],
    })
    const message = {
      from: name === 'resend' && i % 11 === 0 ? undefined : person(i),
      to: [person(i + 1), person(i + 2)],
      cc: i % 2 ? [person(i + 3)] : undefined,
      bcc: i % 3 ? [person(i + 4)] : undefined,
      replyTo: i % 5 ? person(i + 5) : undefined,
      subject: 'Title ' + i,
      text: i % 3 ? 'Hello 😄' : undefined,
      html: i % 2 || i % 3 === 0 ? '<p>Hello</p>' : undefined,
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
    if (i === 41) message.subject = 'bad\nline'
    if (i === 42) message.to[0].address = 'bad\rline'
    if (i === 43) {
      delete message.html
      delete message.text
    }
    let result
    try {
      result = await send(message)
    } catch (e) {
      if (i < 41 || i > 43) throw new Error('Loopback transport failed for ' + name + ' ' + i)
      result = { error: e.message }
    }
    rows.push({ name, message, sandbox, result })
  }
}
process.stdout.write(JSON.stringify(rows))
