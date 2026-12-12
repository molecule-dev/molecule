import { registerHooks } from 'node:module'
// Replace only the SDK boundary. All projections and failures run through the published providers.
const clients = {
  twilio: 'export default () => globalThis.client',
  '@vonage/server-sdk': 'export class Vonage {constructor(){return globalThis.client}}',
}
registerHooks({
  resolve(name, context, next) {
    if (Object.hasOwn(clients, name))
      return {
        url: 'data:text/javascript,' + encodeURIComponent(clients[name]),
        shortCircuit: true,
      }
    return next(name, context)
  },
})
const scheduledAt = new Date('2027-01-02T03:04:05.321Z')
const callbackUrl = 'https://example.invalid/receipt'
const config = {
  accountSid: 'account',
  authToken: 'auth',
  apiKey: 'sample',
  apiSecret: 'secret',
  defaultFrom: 'demo',
}
const results = {}
const statuses = [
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
]
for (const name of ['twilio', 'vonage']) {
  const { createProvider } = await import('@molecule/api-sms-' + name)
  const calls = [],
    samples = []
  function messages(id) {
    return {
      async fetch() {
        calls.push(['get', id])
        return {
          sid: id,
          status: id,
          dateUpdated: scheduledAt,
          errorMessage: id === 'failed' ? 'invalid' : null,
        }
      },
    }
  }
  messages.create = async (params) => {
    calls.push(['send', params])
    if (params.to === 'error') throw Error('offline')
    return { sid: 'id', to: params.to, status: params.to }
  }
  globalThis.client = {
    messages,
    sms: {
      async send(params) {
        calls.push(['send', params])
        if (params.to === 'error')
          throw Object.assign(Error('rejected'), {
            response: { messages: [{ errorText: 'unsupported' }] },
          })
        return {
          messages: [
            params.to === 'failed'
              ? { status: '1' }
              : { 'message-id': 'id', to: params.to, status: '0' },
          ],
        }
      },
    },
  }
  const provider = createProvider(config)
  async function run(method, args, missing) {
    const sample = { method, args, missing }
    try {
      sample.value = await (missing ? createProvider({ ...config, [missing]: '' }) : provider)[
        method
      ](...args)
    } catch (e) {
      sample.error = e.message
    }
    samples.push(sample)
  }
  for (const field of name === 'twilio'
    ? ['accountSid', 'authToken', 'defaultFrom']
    : ['apiKey', 'apiSecret', 'defaultFrom'])
    await run('send', ['test', 'text'], field)
  await run('send', ['test', 'callback', { from: 'custom', callbackUrl }])
  await run('send', ['scheduled', 'soon', { scheduledAt, callbackUrl }])
  for (const status of statuses) await run('getStatus', [status])
  await run('send', ['error', 'rejected'])
  await run('sendBulk', [[...statuses, 'error'].map((to) => ({ to, message: 'bulk' }))])
  await run('sendBulk', [[]])
  results[name] = { samples, calls }
}
console.log(JSON.stringify(results))
