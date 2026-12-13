import { createProvider as webhook } from '@molecule/api-notifications-webhook'
import { createProvider as slack } from '@molecule/api-notifications-slack'
const NativeDate = Date
globalThis.Date = class extends NativeDate {
  constructor(...args) {
    super(...(args.length ? args : [0]))
  }
}
const url = 'https://example.invalid/incoming'
const input = { subject: 'Hello & <世界>', body: 'line\n"test"', metadata: { id: 5 } }
const results = []
for (const create of [webhook, slack]) {
  const calls = []
  let status = 200
  globalThis.fetch = async (target, { method, headers, body, signal }) => {
    calls.push({ target, method, headers, body })
    if (status === -1) throw new Error('offline')
    if (status === -2)
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      )
    return new Response(null, { status })
  }
  const missing = create({ url: '', webhookUrl: '', secret: '' })
  const plain = create({ url, webhookUrl: url, secret: '' })
  const provider = create({ url, webhookUrl: url, secret: 'fixture', timeoutMs: 8 })
  const outcomes = [await missing.send(input), await plain.send({ subject: 'a', body: 'b' })]
  for (status of [201, 204, 400, 503, -1, -2]) outcomes.push(await provider.send(input))
  results.push({ name: provider.name, calls, outcomes })
}
console.log(JSON.stringify(results))
