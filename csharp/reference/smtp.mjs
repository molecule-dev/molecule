import { readFileSync } from 'node:fs'
import { connectSmtp, buildTransportOptions } from '@molecule/api-smtp'
import assert from 'node:assert/strict'
const subject = readFileSync(0, 'utf8')
assert.match(subject, /^mail-[a-f0-9]{32}$/)
const config = { host: '127.0.0.1', port: Number(process.env.MOLECULE_TEST_SMTP_PORT), auth: null }
const options = [
  config,
  { ...config, secure: true, auth: { user: 'fixture', pass: 'sample' } },
  {
    ...config,
    requireTLS: true,
    auth: { user: 'fixture', accessToken: 'sample' },
    socketTimeoutMs: 1234,
  },
].map(buildTransportOptions)
const errors = []
async function check(fn) {
  try {
    await fn()
  } catch (e) {
    errors.push([e.code, e.message])
  }
}
for (const input of [
  null,
  { ...config, host: '' },
  { ...config, port: 0 },
  { ...config, auth: { user: 'a' } },
])
  await check(() => connectSmtp(input))
const client = await connectSmtp(config)
await client.verify()
const sent = await client.sendMail({
  subject,
  from: 'Sender <from@example.test>',
  to: ['a@example.test', 'b@example.test'],
  cc: 'c@example.test',
  bcc: 'd@example.test',
  replyTo: 'e@example.test',
  text: 'Hi café',
  html: '<b>Hi</b>',
  headers: { 'X-Test': 'fixture' },
  attachments: [
    {
      filename: 'bytes.bin',
      content: new Uint8Array([0, 1, 255]),
      contentType: 'application/octet-stream',
    },
  ],
})
assert.ok(sent.messageId)
assert.ok(sent.response)
await client.disconnect()
await client.disconnect()
await check(() => client.verify())
await check(() => client.sendMail({}))
const fake = await connectSmtp(
  { ...config, auth: { user: 'abc', pass: 'sample' } },
  {
    createTransport: () => ({
      verify() {
        throw new Error('test sample c2FtcGxl')
      },
      sendMail() {
        throw Object.assign(new Error('secret'), { responseCode: 535 })
      },
    }),
  },
)
await check(() => fake.verify())
await check(() => fake.sendMail({}))
console.log(JSON.stringify({ options, errors, accepted: sent.accepted, rejected: sent.rejected }))
