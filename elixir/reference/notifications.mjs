import { createProvider as webhook } from '@molecule/api-notifications-webhook'
import { createProvider as slack } from '@molecule/api-notifications-slack'
const results = {}
const url = 'https://delivery.test/notify'
const note = { subject: 'Notice', body: 'Hello & welcome', metadata: { id: 'a' } }
for (const [kind, make] of Object.entries({ webhook, slack })) {
  const calls = []
  const missing = await make({ url: '', webhookUrl: '' }).send(note)
  for (const status of [200, 401, 503]) {
    const secret = status === 200 ? 'test' : ''
    globalThis.fetch = async (target, { method, headers, body }) => {
      calls.push({ target, method, headers, body, status, secret })
      return new Response('', { status })
    }
    const provider = make({ url, secret, webhookUrl: url })
    const result = await provider.send(note)
    Object.assign(calls.at(-1), { result, name: provider.name })
  }
  globalThis.fetch = async () => {
    throw TypeError('fetch failed')
  }
  const failed = await make({ url, webhookUrl: url, secret: '' }).send(note)
  results[kind] = { note, missing, calls, failed }
}
console.log(JSON.stringify(results))
