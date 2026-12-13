import { createWebhookCaptureProvider as capture } from '@molecule/api-webhook-capture'
import { createProvider as http } from '@molecule/api-webhook-http'
import { createProvider as queue } from '@molecule/api-webhook-queue'
import { setSink } from '@molecule/api-activity'
import { setTimeout as delay } from 'node:timers/promises'
const event = 'account.changed',
  payload = { n: 2 },
  url = 'http://127.0.0.1:1/test'
const logs = []
setSink({ record: async (msg) => logs.push(msg) })
const result = { logs }
for (const [k, p] of [
  ['capture', capture()],
  ['http', http({ retryDelay: 1 })],
  ['queue', queue({ baseDelay: 1 })],
]) {
  const row = (result[k] = {})
  const r = (row.registration = await p.register(url, [event], {
    secret: 'fixture',
    retryCount: 1,
  }))
  row.list = await p.list()
  if (k !== 'capture') row.noMatch = await p.dispatch('other', payload)
  row.results = await p.dispatch(event, payload)
  const id = row.results[0].deliveryId
  for (let i = 0; i < 100; i++) {
    row.history = await p.getDeliveryLog(r.id)
    if (k !== 'queue' || row.history.length > 0) break
    await delay(5)
  }
  row.retry = await p.retry(id)
  for (let i = 0; i < 100; i++) {
    row.final = await p.getDeliveryLog(r.id)
    if (k !== 'queue' || row.final.length === 2) break
    await delay(5)
  }
  row.page = await p.getDeliveryLog(r.id, { offset: 1, limit: 1 })
  await p.unregister(r.id)
  row.empty = await p.list()
  if (k !== 'capture') {
    row.errors = []
    for (const f of [() => p.unregister('missing'), () => p.retry('missing'), () => p.retry(id)]) {
      try {
        await f()
      } catch (e) {
        row.errors.push(e.message.replace(r.id, '<webhook>'))
      }
    }
  }
}
const real = capture({
  async dispatch(e) {
    if (e === 'offline') throw Error('transport failed')
    return []
  },
})
await real.dispatch('ok', payload)
try {
  await real.dispatch('offline', payload)
} catch (e) {
  result.error = e.message
}
console.log(JSON.stringify(result))
