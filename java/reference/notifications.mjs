import { bond } from '@molecule/api-bond'
import * as api from '@molecule/api-notifications'
import * as slack from '@molecule/api-notifications-slack'
import * as webhook from '@molecule/api-notifications-webhook'
import { strict as assert } from 'node:assert'
const base = process.argv[2]
const now = '2026-03-04T01:02:03.456Z'
globalThis.Date = class extends Date {
  constructor() {
    super(now)
  }
}
const logs = []
bond('logger', {
  warn: (msg) => logs.push(['warn', msg]),
  error: (msg) => logs.push(['error', msg]),
})
const notification = { subject: 'Résumé', body: 'Text\n<&>', metadata: { hello: 'world' } }
const out = [api.hasProvider(), api.getProvider('missing'), await api.notifyAll(notification)]
const providers = [
  slack.createProvider({ webhookUrl: base + '/slack' }),
  webhook.createProvider({ url: base + '/webhook', secret: 'fixture' }),
]
for (const p of providers) {
  api.setProvider(p.name, p)
  assert.equal(api.getProvider(p.name), p)
}
api.setProvider('broken', {
  name: 'internal',
  send: async () => {
    throw new Error('unavailable')
  },
})
out.push(
  api.hasProvider(),
  [...api.getAllProviders().keys()],
  await api.notifyAll(notification),
  logs,
)
out.push(
  await slack.createProvider({ webhookUrl: '' }).send(notification),
  await webhook.createProvider({ url: '' }).send(notification),
)
out.push(
  await webhook
    .createProvider({ url: base + '/unsigned', secret: '' })
    .send({ subject: 'test', body: '' }),
)
console.log(JSON.stringify(out))
