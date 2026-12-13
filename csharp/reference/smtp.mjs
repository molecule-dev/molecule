import { text as readStdin } from 'node:stream/consumers'
import { connectSmtp, buildTransportOptions } from '@molecule/api-smtp'
import assert from 'node:assert/strict'

const rawInput = await readStdin(process.stdin)
const parsed = rawInput.startsWith('{') ? JSON.parse(rawInput) : { subject: rawInput }
const subject = parsed.subject
const filePath = parsed.filePath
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
  { ...config, auth: { user: 'fixture', pass: '' } },
  { ...config, auth: { user: 'fixture', accessToken: '' } },
].map(buildTransportOptions)

const errors = []
async function check(fn) {
  try {
    await fn()
  } catch (e) {
    errors.push({ code: e.code, message: e.message, responseCode: e.responseCode ?? null })
  }
}

for (const input of [
  null,
  { ...config, host: '' },
  { ...config, port: 0 },
  { ...config, port: -1 },
  { ...config, auth: { user: null, pass: 'x' } },
  { ...config, auth: { user: 'a' } },
]) {
  await check(() => connectSmtp(input))
}

// Empty pass / accessToken are accepted by validateConfig and do not corrupt error strings
for (const auth of [
  { user: 'fixture', pass: '' },
  { user: 'fixture', accessToken: '' },
]) {
  const emptyClient = await connectSmtp(
    { ...config, auth },
    {
      createTransport: () => ({
        async verify() {
          throw new Error('plain failure')
        },
        async sendMail() {
          return { messageId: '<empty>', accepted: ['a@test'], rejected: [], response: '250 OK' }
        },
        close() {},
      }),
    },
  )
  await check(() => emptyClient.verify())
}

// Live Mailpit send (with bytes attachment, file-path attachment, and multi-value headers)
const client = await connectSmtp(config)
await client.verify()
const attachments = [
  {
    filename: 'bytes.bin',
    content: new Uint8Array([0, 1, 255]),
    contentType: 'application/octet-stream',
  },
]
if (filePath) {
  attachments.push({
    filename: 'from-disk.txt',
    path: filePath,
    contentType: 'text/plain',
  })
}
const sent = await client.sendMail({
  subject,
  from: 'Sender <from@example.test>',
  to: ['a@example.test', 'b@example.test'],
  cc: 'c@example.test',
  bcc: 'd@example.test',
  replyTo: 'e@example.test',
  text: 'Hi café',
  html: '<b>Hi</b>',
  headers: { 'X-Test': 'fixture', 'X-Multi': ['first', 'second'] },
  attachments,
})
assert.ok(sent.messageId)
assert.ok(sent.response)
await client.disconnect()
await client.disconnect()
await check(() => client.verify())
await check(() => client.sendMail({}))

// Fake transport error normalization + password & OAuth2 redaction + [REDACTED] fallback + rejected recipients
const fakePass = await connectSmtp(
  { ...config, auth: { user: 'abc', pass: 'sample' } },
  {
    createTransport: () => {
      const verifyErrors = [
        new Error('test sample c2FtcGxl'),
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNECTION' }),
        Object.assign(new Error('greeting timed out'), { code: 'ETIMEDOUT' }),
        new Error('STARTTLS is required'),
        Object.assign(new Error('auth 530'), { responseCode: 530 }),
      ]
      let vi = 0
      const sendErrors = [
        Object.assign(new Error('secret'), { responseCode: 535 }),
        Object.assign(new Error('mailbox unavailable sample'), { responseCode: 550 }),
      ]
      let si = 0
      return {
        async verify() {
          throw verifyErrors[vi++]
        },
        async sendMail() {
          if (si < sendErrors.length) throw sendErrors[si++]
          return {
            messageId: '<fake-1>',
            accepted: ['ok@example.test'],
            rejected: ['bad1@example.test', { address: 'bad2@example.test' }],
            response: '250 OK sample ' + Buffer.from('\0abc\0sample').toString('base64'),
          }
        },
        close() {},
      }
    },
  },
)
for (let i = 0; i < 5; i++) await check(() => fakePass.verify())
for (let i = 0; i < 2; i++) await check(() => fakePass.sendMail({}))
const fakeSendPass = await fakePass.sendMail({})

const oauthToken = 'ya29.secret-token'
const xoauth2 = Buffer.from(`user=me@example.test\x01auth=Bearer ${oauthToken}\x01\x01`).toString(
  'base64',
)
const fakeOAuth = await connectSmtp(
  { ...config, auth: { user: 'me@example.test', accessToken: oauthToken } },
  {
    createTransport: () => ({
      async verify() {
        throw new Error(
          `failed ${oauthToken} ${Buffer.from(oauthToken).toString('base64')} ${xoauth2}`,
        )
      },
      async sendMail() {
        return {
          messageId: '<oauth-1>',
          accepted: ['ok@example.test'],
          rejected: [],
          response: `250 accepted ${oauthToken} ${xoauth2}`,
        }
      },
      close() {},
    }),
  },
)
await check(() => fakeOAuth.verify())
const fakeSendOAuth = await fakeOAuth.sendMail({})

// [REDACTED] substring fallback: password "ED" is inside "[REDACTED]", so marker becomes ""
const fakeMarker = await connectSmtp(
  { ...config, auth: { user: 'u', pass: 'ED' } },
  {
    createTransport: () => ({
      async verify() {
        throw new Error('fail ED here')
      },
      async sendMail() {
        return { messageId: '<m>', accepted: [], rejected: [], response: '250 ED ok' }
      },
      close() {},
    }),
  },
)
await check(() => fakeMarker.verify())
const fakeSendMarker = await fakeMarker.sendMail({})

console.log(
  JSON.stringify({
    options,
    errors,
    accepted: sent.accepted,
    rejected: sent.rejected,
    fakeResults: [fakeSendPass, fakeSendOAuth, fakeSendMarker],
  }),
)
