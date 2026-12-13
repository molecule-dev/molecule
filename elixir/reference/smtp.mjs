import { connectSmtp } from '@molecule/api-smtp'
const local = { host: '127.0.0.1', port: 1025, auth: null }
const message = {
  from: 'a@example.test',
  to: ['b@example.test', 'c@example.test'],
  cc: 'other@example.test',
  bcc: 'hidden@example.test',
  replyTo: 'reply@example.test',
  text: 'Hi\n.Line',
  html: '<b>Hi</b>',
  headers: { 'X-Fixture': 'ok' },
  attachments: [{ filename: 'note.txt', content: 'file', contentType: 'text/plain' }],
  subject: process.argv[2] || 'Fixture',
}
if (process.argv[2]) {
  const client = await connectSmtp(local)
  await client.verify()
  const result = await client.sendMail(message)
  await client.disconnect()
  console.log(JSON.stringify({ message, result }))
} else {
  const auth = { user: 'fixture', pass: 'sample value' }
  const opts = { ...local, auth }
  const rows = []
  const errorRow = (e) => ({ code: e.code, message: e.message, responseCode: e.responseCode })
  for (const config of [
    null,
    {},
    { host: 'x', port: 0 },
    ...['bad', {}, { user: 1 }, { user: 'u' }].map((auth) => ({ ...local, auth })),
  ]) {
    try {
      await connectSmtp(config)
      throw Error('expected invalid config')
    } catch (e) {
      rows.push({ config, error: errorRow(e) })
    }
  }
  const runs = []
  for (const config of [
    local,
    opts,
    {
      ...local,
      auth: { user: 'u', accessToken: 'token value' },
      secure: true,
      requireTLS: true,
      connectionTimeoutMs: 1,
      greetingTimeoutMs: 2,
      socketTimeoutMs: 3,
    },
  ]) {
    const run = { config, steps: [] }
    let step
    function check() {
      if (step.failure) throw step.failure
    }
    const client = await connectSmtp(config, {
      createTransport(options) {
        run.options = options
        return {
          verify() {
            check()
          },
          sendMail(payload) {
            check()
            step.request = payload
            return {
              accepted: ['x', { address: 'y' }],
              rejected: [{ address: 'z' }],
              response: '250 sample value token value',
            }
          },
          close() {
            check()
          },
        }
      },
    })
    const failures = [
      'EAUTH',
      'ETLS',
      'ESOCKET',
      'ETIMEDOUT',
      'ETIME',
      'ECONNECTION',
      'ENOTFOUND',
      'ECONNREFUSED',
      'EDNS',
      'OTHER',
    ].map((code) => ({
      code,
      message: 'sample value token value ' + Buffer.from(auth.pass).toString('base64'),
    }))
    failures.push(
      { responseCode: 535 },
      { responseCode: 530 },
      { message: 'Requires STARTTLS' },
      { responseCode: 555, message: 'failed' },
    )
    for (const [op, failure] of [
      ['verify'],
      ['sendMail'],
      ...failures.map((e) => ['sendMail', e]),
      ['verify', { message: 'network' }],
      ['disconnect', { message: 'close' }],
      ['disconnect'],
      ['disconnect'],
      ['verify'],
      ['sendMail'],
    ]) {
      step = { op, failure }
      try {
        step.value = (await client[op](message)) ?? null
      } catch (e) {
        step.error = errorRow(e)
      }
      run.steps.push(step)
    }
    runs.push(run)
  }
  console.log(JSON.stringify({ message, rows, runs }))
}
