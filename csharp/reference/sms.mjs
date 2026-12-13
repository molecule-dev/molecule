import { createRequire } from 'node:module'
import nock from 'nock'
import assert from 'node:assert/strict'
nock.disableNetConnect()
for (const name of [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'TWILIO_CA_BUNDLE',
  'TWILIO_REGION',
  'TWILIO_EDGE',
])
  delete process.env[name]
const require = createRequire(import.meta.url)
const axios = createRequire(require.resolve('twilio'))('axios')
const sid = 'AC' + '0'.repeat(32)
const messageId = 'SM' + '1'.repeat(32)
const callbackUrl = 'https://example.test/receipt'
const to = 'fixture-destination'
const rows = []
let calls = []
let steps = []
const auth = 'test-only'
axios.defaults.adapter = async (request) => {
  const headers = request.headers.toJSON()
  const url = new URL(request.url)
  assert.equal(url.origin, 'https://api.twilio.com')
  assert.equal(headers.Authorization, 'Basic ' + Buffer.from(sid + ':' + auth).toString('base64'))
  const step = steps[calls.length]
  calls.push({
    url: url.href,
    method: request.method.toUpperCase(),
    body: request.data ? Object.fromEntries(new URLSearchParams(request.data)) : null,
  })
  return { status: step.status, data: step.reply, headers: {} }
}
const twilio = await import('@molecule/api-sms-twilio')
const vonage = await import('@molecule/api-sms-vonage')
for (const vendor of ['twilio', 'vonage']) {
  const tw = vendor === 'twilio'
  const config = { user: tw ? sid : 'test-client', password: auth, from: 'sender' }
  const api = tw ? twilio : vonage
  async function run(op, args, replies, opts = config) {
    const provider = api.createProvider(
      tw
        ? { accountSid: opts.user, authToken: opts.password, defaultFrom: opts.from }
        : { apiKey: opts.user, apiSecret: opts.password, defaultFrom: opts.from },
    )
    calls = []
    steps = replies
    const record = { vendor, opts, op, args, steps, calls, outcome: {} }
    const scope = nock('https://rest.nexmo.com', {
      reqheaders: {
        authorization: 'Basic ' + Buffer.from('test-client:' + auth).toString('base64'),
      },
    })
    if (!tw)
      for (const step of replies)
        scope.post('/sms/json').reply(function (path, body) {
          calls.push({ url: 'https://rest.nexmo.com' + path, method: 'POST', body })
          return [step.status, step.reply]
        })
    try {
      record.outcome.value = await provider[op](...args)
    } catch (e) {
      record.outcome.error = e.message
    }
    assert.equal(steps.length, calls.length)
    rows.push(record)
  }
  for (const opts of [
    { ...config, user: '' },
    { ...config, password: '' },
    { ...config, from: '' },
  ])
    await run('send', [to, 'test'], [], opts)
  const accept = tw
    ? { status: 201, reply: { sid: messageId, to, status: 'queued' } }
    : {
        status: 200,
        reply: { 'message-count': '1', messages: [{ 'message-id': messageId, to, status: '0' }] },
      }
  const refuse = tw
    ? { status: 400, reply: { message: 'fixture refused', code: 21614 } }
    : {
        status: 200,
        reply: {
          'message-count': '1',
          messages: [{ 'error-text': 'fixture refused', status: '29' }],
        },
      }
  await run('send', [to, 'hello & café', { callbackUrl, from: 'override' }], [accept])
  await run(
    'send',
    [to, 'test', { scheduledAt: new Date('2026-03-07T23:00:00.456Z') }],
    tw ? [accept] : [],
  )
  await run('send', [to, 'test'], [refuse])
  await run(
    'sendBulk',
    [
      [
        { to, message: 'one' },
        { to, message: 'two' },
        { to, message: 'three', options: { from: 'alternate' } },
      ],
    ],
    [accept, refuse, accept],
  )
  await run('sendBulk', [[]], [])
  if (tw) {
    for (const status of [
      'queued',
      'accepted',
      'scheduled',
      'sending',
      'sent',
      'delivered',
      'read',
      'failed',
      'undelivered',
      'canceled',
      'other',
    ]) {
      const reply = {
        status,
        sid: messageId,
        to,
        date_updated: 'Wed, 24 Aug 2016 18:01:14 +0000',
        error_message: status === 'failed' ? 'provider error' : null,
      }
      await run('getStatus', [messageId], [{ status: 200, reply }])
      await run('send', [to, 'hello'], [{ status: 201, reply }])
    }
  } else {
    await run('getStatus', [messageId], [])
    for (const msg of [{ status: '0' }, { status: '0', messageId: 'alternate' }])
      await run(
        'send',
        [to, 'test'],
        [{ status: 200, reply: { 'message-count': '1', messages: [msg] } }],
      )
  }
}
console.log(JSON.stringify(rows))
