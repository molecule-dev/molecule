import nock from 'nock'
import { createProvider as twilio } from '@molecule/api-sms-twilio'
import { createProvider as vonage } from '@molecule/api-sms-vonage'
delete process.env.HTTPS_PROXY
delete process.env.https_proxy
delete process.env.HTTP_PROXY
delete process.env.http_proxy
delete process.env.ALL_PROXY
delete process.env.all_proxy
nock.disableNetConnect()
let row
function reply(path, data) {
  row.requests.push([
    this.req.method,
    'https://api.twilio.com' + path,
    this.req.getHeader('authorization'),
    data ? Object.fromEntries(new URLSearchParams(data)) : null,
  ])
  return [200, JSON.stringify(row.result), { 'content-type': 'application/json' }]
}
nock('https://api.twilio.com').persist().post(/.*/).reply(reply).get(/.*/).reply(reply)
globalThis.fetch = async (url, o) => {
  row.requests.push([
    String(o.method).toUpperCase(),
    String(url),
    new Headers(o.headers).get('authorization'),
    JSON.parse(o.body),
  ])
  return new Response(JSON.stringify(row.result), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}
const isTwilio = process.argv[2] === 'twilio'
const factory = isTwilio ? twilio : vonage
const config = {
  accountSid: 'ACfixture',
  authToken: 'fixture',
  apiKey: 'key',
  apiSecret: 'fixture',
  defaultFrom: '456',
}
const response = isTwilio
  ? { sid: 'SMtest', status: 'queued', to: '123' }
  : { 'message-count': '1', messages: [{ 'message-id': 'abc', status: '0', to: '123' }] }
const rows = []
const first = ['123', 'hi + ☀', null]
const batch = [
  { to: '123', message: 'a' },
  { to: '456', message: 'b', options: { from: '' } },
]
for (const [op, args, result = response, options = {}] of [
  ['send', first],
  ['send', ['123', 'hello', { from: '321', callbackUrl: 'https://example.test/receipt' }]],
  ['send', ['123', 'hello', { scheduledAt: '2027-01-03T00:00:00Z' }]],
  ...[...(isTwilio ? ['accountSid', 'authToken'] : ['apiKey', 'apiSecret']), 'defaultFrom'].map(
    (key) => ['send', first, response, { [key]: '' }],
  ),
  ['sendBulk', [batch]],
  ['sendBulk', [[]]],
  ...(isTwilio
    ? [
        ...[
          'accepted',
          'queued',
          'scheduled',
          'sending',
          'sent',
          'delivered',
          'read',
          'failed',
          'undelivered',
          'canceled',
          'unknown',
        ].flatMap((status) => {
          const obj = {
            ...response,
            status,
            date_updated: 'Wed, 18 May 2022 14:25:17 +0000',
            error_message: status === 'failed' ? 'rejected' : null,
          }
          return [
            ['send', first, obj],
            ['getStatus', ['SMtest'], obj],
          ]
        }),
        ['sendBulk', [batch], { ...response, status: 'failed' }],
      ]
    : [
        ['getStatus', ['msg']],
        [
          'send',
          first,
          { 'message-count': '1', messages: [{ status: '3', 'error-text': 'rejected' }] },
        ],
        ['send', first, { 'message-count': '1', messages: [{ status: '0', 'message-id': 'abc' }] }],
        [
          'sendBulk',
          [batch],
          { 'message-count': '1', messages: [{ status: '3', 'error-text': 'rejected' }] },
        ],
      ]),
]) {
  row = { op, args, result, options, requests: [] }
  const p = factory({ ...config, ...options })
  const input = structuredClone(args)
  if (input[2]?.scheduledAt) input[2].scheduledAt = new Date(input[2].scheduledAt)
  try {
    row.value = await p[op](...input)
  } catch (e) {
    row.error = e.message
  }
  rows.push(row)
}
console.log(JSON.stringify(rows))
