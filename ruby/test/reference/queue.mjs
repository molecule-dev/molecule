import * as api from '@molecule/api-queue'
import { createProvider } from '@molecule/api-queue-memory'
const result = {}
try {
  api.getProvider()
} catch (error) {
  result.error = error.message
}
const provider = createProvider({ handlerFailureRedeliveryDelaySeconds: 0 })
api.setProvider(provider)
const fifo = await provider.createQueue('tasks', { fifo: true })
result.same = api.queue('tasks') === fifo
const item = {
  body: { name: 'one' },
  groupId: 'g',
  id: '1',
  deduplicationId: 'dup',
  attributes: { attempt: true },
}
result.ids = [await api.send('tasks', item), await api.send('tasks', { ...item, id: 'dup' })]
item.body.name = 'mutated'
result.batch = await fifo.sendBatch([
  { id: '2', body: 2, groupId: 'g' },
  { id: '3', body: 3, groupId: 'other' },
])
const extract = (messages) =>
  messages.map(({ id, body, attributes, receiveCount }) => [
    id,
    structuredClone(body),
    attributes,
    receiveCount,
  ])
const leased = await api.receive('tasks')
result.first = extract(leased)
result.blocked = extract(await fifo.receive())
leased[0].body.name = 'edited'
await leased[0].nack()
const [retry] = await fifo.receive()
result.retry = extract([retry])
result.renewed = retry.receiptHandle !== leased[0].receiptHandle
await leased[0].ack()
result.size = await fifo.size()
await retry.ack()
await leased[1].ack()
result.last = extract(await fifo.receive())
await fifo.purge()
result.purged = await fifo.size()
const stuck = await provider.createQueue('bad', {
  deadLetterQueue: { name: 'dead', maxReceiveCount: 1 },
})
await stuck.send({ id: 'stuck', body: 'bad' })
await stuck.receive({ visibilityTimeout: 0 })
await stuck.receive()
result.dead = extract(await api.receive('dead'))
result.names = await provider.listQueues()
await provider.deleteQueue('tasks')
try {
  await fifo.send({ body: 1 })
} catch (error) {
  result.closed = error.message
}
result.after = await fifo.receive()
const calls = []
let stop
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no redelivery')), 3000)
  stop = api.subscribe('subscription', async (message) => {
    calls.push(message.receiveCount)
    if (calls.length === 1) throw new Error('test failure')
    clearTimeout(timer)
    resolve()
  })
  api.send('subscription', { body: 1 }).catch(reject)
})
stop()
result.calls = calls
await provider.close()
result.remaining = await provider.listQueues()
console.log(JSON.stringify(result))
