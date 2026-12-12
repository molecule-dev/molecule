import { createRequire } from 'node:module'
import nock from 'nock'
import { createProvider as twilio } from '@molecule/api-sms-twilio'
import { createProvider as vonage } from '@molecule/api-sms-vonage'
nock.disableNetConnect()
const require = createRequire(import.meta.url)
const axios = createRequire(require.resolve('twilio'))('axios')
const pending = []
axios.defaults.adapter = async (config) => {
  const { row, fixture } = pending.shift()
  row.requests.push({
    url: config.url,
    method: config.method.toUpperCase(),
    body: config.data ? Object.fromEntries(new URLSearchParams(config.data)) : null,
    authorization: config.headers.Authorization,
    fixture,
  })
  return { status: 200, statusText: 'OK', headers: {}, config, data: fixture }
}

const all = {}
for (const [name, create] of Object.entries({ twilio, vonage })) {
  const tw = name === 'twilio'
  const config = tw
    ? { accountSid: 'AC' + '1'.repeat(32), authToken: 'fixture', defaultFrom: '+12025550110' }
    : { apiKey: 'public-fixture', apiSecret: 'private-fixture', defaultFrom: 'Test' }
  const vendor = tw ? 'https://api.twilio.com' : 'https://rest.nexmo.com'
  const to = '+12025550111'
  const callbackUrl = 'https://receiver.invalid/callback'
  const scheduledAt = new Date('2030-01-01T00:00:00.000Z')
  const messages = [
    { to, message: 'a' },
    { to, message: 'b' },
    { to, message: 'c' },
  ]
  const cases = []
  const base = Object.keys(config)
  for (const [method, args, status, override = {}] of [
    ...base.map((key) => ['send', [to, 'check'], null, { [key]: '' }]),
    ['send', [to, 'hello ✓', { callbackUrl, from: '+12025550112' }], 'sent'],
    ['send', [to, 'later', { scheduledAt }], 'scheduled'],
    ['sendBulk', [messages], ['delivered', 'failed', 'queued']],
    ...[
      'queued',
      'accepted',
      'scheduled',
      'sent',
      'sending',
      'delivered',
      'read',
      'failed',
      'undelivered',
      'canceled',
      'other',
    ].map((s) => ['getStatus', ['msg1'], s]),
  ]) {
    const provider = create({ ...config, ...override })
    const row = { method, args, config: { ...config, ...override }, requests: [] }
    if (status && (tw || (method !== 'getStatus' && !args[2]?.scheduledAt))) {
      for (const state of [status].flat()) {
        const fixture = tw
          ? {
              sid: 'msg1',
              to,
              status: state,
              date_updated: 'Mon, 02 Mar 2026 12:00:00 +0000',
              ...(state === 'failed' ? { error_message: 'rejected' } : {}),
            }
          : {
              'message-count': 1,
              messages: [
                {
                  'message-id': 'msg1',
                  to,
                  status: state === 'failed' ? '4' : '0',
                  'error-text': 'rejected',
                },
              ],
            }
        const verb = method === 'getStatus' ? 'get' : 'post'
        if (tw) {
          pending.push({ row, fixture })
          continue
        }
        nock(vendor)
          [verb](/.*/)
          .reply(function (path, body) {
            row.requests.push({
              url: vendor + path,
              method: verb.toUpperCase(),
              body,
              authorization: this.req.headers.authorization,
              fixture,
            })
            return [200, fixture, { 'content-type': 'application/json' }]
          })
      }
    }
    try {
      row.result = await provider[method](...args)
    } catch (e) {
      row.error = e.message
    }
    if (!nock.isDone() || pending.length)
      throw Error('SDK fixture not consumed ' + JSON.stringify(row))
    cases.push(row)
  }
  all[name] = cases
}
process.stdout.write(JSON.stringify(all))
