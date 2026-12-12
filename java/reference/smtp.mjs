import { buildTransportOptions, connectSmtp } from '@molecule/api-smtp'
const options = []
const failures = []
for (const auth of [
  null,
  { user: 'test', pass: 'fixture-value' },
  { user: 'test', accessToken: 'fixture-token' },
]) {
  for (let i = 0; i < 32; i++) {
    const config = {
      host: 'localhost',
      port: 1025,
      secure: !!(i & 1),
      requireTLS: !!(i & 2),
      connectionTimeoutMs: i & 4 ? 500 : undefined,
      socketTimeoutMs: i & 8 ? 600 : undefined,
      greetingTimeoutMs: i & 16 ? 800 : undefined,
      auth,
    }
    options.push([config, buildTransportOptions(config)])
  }
}
const auth = { user: 'test', pass: 'fixture-value' }
const config = {
  host: '127.0.0.1',
  port: Number(process.env.MAILPIT_SMTP_PORT || 1025),
  auth: null,
}
for (const input of [
  null,
  { ...config, host: '' },
  { ...config, port: 0 },
  { ...config, auth: { pass: 'fixture-value' } },
  { ...config, auth: { user: 'test' } },
]) {
  try {
    await connectSmtp(input)
  } catch (e) {
    failures.push([input, e.code, e.message])
  }
}
const masks = []
const client = await connectSmtp(
  { ...config, auth },
  {
    createTransport: () => ({
      verify: async () => {
        throw new Error(
          'test ' +
            auth.pass +
            ' ' +
            Buffer.from(auth.pass).toString('base64') +
            ' ' +
            Buffer.from('\0test\0' + auth.pass).toString('base64') +
            ' ' +
            Buffer.from('user=test\x01auth=Bearer ' + auth.pass + '\x01\x01').toString('base64'),
        )
      },
    }),
  },
)
try {
  await client.verify()
} catch (e) {
  masks.push(e.message)
}
await client.disconnect()
await client.disconnect()
try {
  await client.verify()
} catch (e) {
  masks.push(e.code, e.message)
}
const result = { options, failures, masks }
if (process.argv[2]) {
  const live = await connectSmtp(config)
  try {
    await live.verify()
    const sent = await live.sendMail({
      from: 'sender@example.test',
      to: ['a@example.test', 'b@example.test'],
      cc: ['cc@example.test'],
      bcc: ['bcc@example.test'],
      replyTo: 'reply@example.test',
      subject: process.argv[2],
      text: 'Hello 🌍',
      html: '<strong>Hello 🌍</strong>',
      attachments: [
        { filename: 'note.txt', content: new Uint8Array([97, 98, 99]), contentType: 'text/plain' },
      ],
      headers: { 'X-Contract': 'mail' },
    })
    result.sent = sent
  } finally {
    await live.disconnect()
  }
}
process.stdout.write(JSON.stringify(result))
