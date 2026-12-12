import * as api from '@molecule/api-queue'
import { createProvider } from '@molecule/api-queue-memory'
import { bond } from '@molecule/api-bond'
import { setTimeout as delay } from 'node:timers/promises'
bond('logger', { debug() {}, warn() {}, error() {} })
const rows = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  rows.push(e.message)
}
const provider = createProvider()
api.setProvider(provider)
rows.push(api.hasProvider(), api.getProvider() === provider)
let now = 1000000
Date.now = () => now
const q = await provider.createQueue('work', {
  fifo: true,
  visibilityTimeout: 2,
  deadLetterQueue: { name: 'dead', maxReceiveCount: 2 },
})
rows.push(q === api.queue('work'), q.name, await provider.listQueues())
const msg = (id, groupId, delaySeconds = 0) => ({
  id,
  groupId,
  delaySeconds,
  body: { id },
  attributes: { source: 'x' },
  deduplicationId: id,
})
const initial = msg('a', '1', 1)
rows.push(await api.send('work', initial))
initial.body.id = 'changed'
rows.push(await q.sendBatch([msg('a', '1'), msg('b', '1'), msg('c', '2')]), await q.size())
async function take(name = 'work') {
  const batch = await api.receive(name)
  rows.push(
    batch.map((m) => [
      m.id,
      m.body.id,
      m.attributes.source,
      m.receiveCount,
      m.sentTimestamp.getTime(),
      m.receiptHandle.length,
    ]),
  )
  return batch
}
const [c] = await take()
await c.ack()
now += 1000
const [first] = await take()
first.body.id = 'changed'
await take()
now += 2000
const [again] = await take()
await first.ack()
rows.push(first.receiptHandle !== again.receiptHandle, await q.size())
await again.nack()
await take()
await take('dead')
await take()
await q.purge()
rows.push(await q.size(), await provider.listQueues())
await provider.deleteQueue('work')
try {
  await q.send(msg('d', '1'))
} catch (e) {
  rows.push(e.message)
}
rows.push(await q.receive(), await provider.listQueues())
const expired = await provider.createQueue('expired', { messageRetentionSeconds: 1 })
await expired.send(msg('e', '1'))
now += 1000
rows.push(await expired.receive(), await expired.size())
let handled
const unsubscribe = api.subscribe('subscription', async (m) => {
  handled = m.id
})
await api.send('subscription', msg('f', '1'))
await delay(5)
unsubscribe()
rows.push(handled, await api.queue('subscription').size())
await provider.close()
rows.push(await provider.listQueues())
console.log(JSON.stringify(rows))
