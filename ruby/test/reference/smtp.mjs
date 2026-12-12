import * as api from '@molecule/api-smtp'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
const { capture, subject, port } = JSON.parse(readFileSync(0, 'utf8'))
process.env.SENDMAIL_PATH = capture
const mailer = await import('@molecule/api-emails-sendmail')
const base = { host: '127.0.0.1', port, auth: null }
async function error(fn) {
  try {
    await fn()
  } catch (e) {
    return [e.code ?? null, e.message]
  }
  throw new Error('Failure expected')
}
const invalid = []
for (const options of [
  null,
  {},
  { host: 'test' },
  { ...base, auth: 'x' },
  { ...base, auth: {} },
  { ...base, auth: { user: 'alice' } },
]) {
  invalid.push([options, await error(() => api.connectSmtp(options))])
}
const options = [
  base,
  {
    ...base,
    secure: true,
    requireTLS: true,
    connectionTimeoutMs: 2000,
    auth: { user: 'fixture', pass: 'test' },
  },
  { ...base, auth: { user: 'fixture', accessToken: 'test' } },
].map((config) => [config, api.buildTransportOptions(config)])
const secret = randomUUID()
const fake = await api.connectSmtp(
  { ...base, auth: { user: 'fixture', pass: secret } },
  {
    createTransport: () => ({
      verify() {
        throw Object.assign(new Error(secret), { responseCode: 535 })
      },
      sendMail() {
        throw new Error('failed ' + secret + ' ' + Buffer.from(secret).toString('base64'))
      },
    }),
  },
)
const failures = [await error(() => fake.verify()), await error(() => fake.sendMail({}))]
const message = {
  subject,
  from: 'sender@example.test',
  to: ['one@example.test'],
  cc: 'two@example.test',
  bcc: 'hidden@example.test',
  replyTo: 'reply@example.test',
  text: 'hello',
  html: '<strong>hello</strong>',
  attachments: [{ filename: 'note.txt', content: 'note', contentType: 'text/plain' }],
}
const client = await api.connectSmtp(base)
await client.verify()
const sent = await client.sendMail(message)
await client.disconnect()
await client.disconnect()
failures.push(await error(() => client.verify()))
const summarize = ({ messageId, response, accepted, rejected }) => [
  Boolean(messageId),
  response.startsWith('250') ? '250' : response,
  accepted,
  rejected,
]
const delivered = await mailer.sendMail(message)
const args = readFileSync(capture + '.args', 'utf8')
  .trim()
  .split('\n')
const errors = [
  await error(() => mailer.sendMail({ ...message, to: '-invalid@example.test' })),
  await error(() => mailer.sendMail({ ...message, to: 'fail@example.test' })),
]
console.log(
  JSON.stringify({
    message,
    options,
    invalid,
    failures,
    sent: summarize(sent),
    delivered: summarize(delivered),
    args,
    errors,
  }),
)
