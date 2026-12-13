import { strict as assert } from 'node:assert'
const origin = process.argv[2]
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
for (const key of Object.keys(process.env))
  if (key.startsWith('AWS_') || key.toLowerCase().endsWith('_proxy')) delete process.env[key]
Object.assign(process.env, {
  AWS_SES_ENDPOINT: origin,
  AWS_ACCESS_KEY_ID: 'fixture',
  AWS_SECRET_ACCESS_KEY: 'fixture',
  AWS_EC2_METADATA_DISABLED: 'true',
})
const { sendMail } = await import('@molecule/api-emails-ses')
const rows = []
for (let i = 0; i < 24; i++) {
  const message = {
    from: 'test@example.test',
    to: ['one@example.test', 'two@example.test'],
    cc: i % 2 ? ['cc@example.test'] : [],
    bcc: i % 3 ? ['hidden@example.test'] : [],
    subject: 'Mail ' + i + ' 🌷',
    text: 'Hi\n.\n世界 ' + i,
    replyTo: 'reply@example.test',
  }
  let result
  try {
    result = await sendMail(message)
  } catch (e) {
    if (i % 6 < 4) throw e
    result = { error: e.message }
  }
  rows.push({ result, message })
}
process.stdout.write(JSON.stringify(rows))
