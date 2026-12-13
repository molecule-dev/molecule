import { createProvider } from '@molecule/api-queue-memory'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
const keepAlive = setTimeout(() => {
  throw new Error('queue stuck')
}, 5000)
const service = createProvider({ handlerFailureRedeliveryDelaySeconds: 0 })
const queue = await service.createQueue('tasks', {
  fifo: true,
  deadLetterQueue: { name: 'dead', maxReceiveCount: 2 },
})
const trace = [queue === service.queue('tasks'), queue.name]
const show = (items) =>
  items.map(({ id, body, attributes, receiveCount, sentTimestamp, receiptHandle }) => {
    assert.ok(sentTimestamp instanceof Date)
    assert.match(receiptHandle, /^[\da-f-]{36}$/)
    return structuredClone([id, body, attributes ?? null, receiveCount])
  })
try {
  const input = {
    id: 'a',
    body: { value: 1 },
    attributes: { tag: 't' },
    groupId: 'one',
    deduplicationId: 'x',
  }
  trace.push(
    await queue.sendBatch([
      input,
      { ...input, id: 'ignored' },
      { id: 'b', body: 'two', groupId: 'one' },
      { id: 'c', body: 3, groupId: 'other' },
    ]),
  )
  input.body.value = 0
  trace.push(await queue.size())
  const batch = await queue.receive()
  trace.push(show(batch))
  batch[0].body.value = 99
  await batch[0].nack()
  await batch[1].ack()
  const [again] = await queue.receive()
  trace.push(show([again]), again.receiptHandle !== batch[0].receiptHandle)
  await batch[0].ack()
  trace.push(await queue.size(), show(await queue.receive()))
  await again.nack()
  trace.push(
    show(await queue.receive()),
    await service.listQueues(),
    show(await service.queue('dead').receive()),
  )
  const next = await queue.receive({ visibilityTimeout: 0 })
  trace.push(show(next))
  const replay = await queue.receive()
  trace.push(show(replay))
  await replay[0].ack()
  const wait = queue.receive({ waitTimeSeconds: 2 })
  await queue.send({ id: 'later', body: false })
  trace.push(show(await wait))
  await queue.purge()
  const expired = await service.createQueue('expired', { messageRetentionSeconds: 0 })
  await expired.send({ id: 'skip', body: true })
  trace.push(show(await expired.receive()), await expired.size())
  const retries = []
  let resolve
  const done = new Promise((r) => (resolve = r))
  const stop = queue.subscribe(async (message) => {
    retries.push(message.receiveCount)
    if (message.receiveCount === 1) throw new Error('retry')
    resolve()
  })
  await queue.send({ id: 'subscription', body: 1 })
  await Promise.race([
    done,
    delay(2500, undefined, { ref: false }).then(() => {
      throw new Error('timeout')
    }),
  ])
  await delay(5)
  stop()
  trace.push(retries, await queue.size())
  const pending = queue.receive({ waitTimeSeconds: 5 })
  await service.deleteQueue('tasks')
  trace.push(await pending, await queue.receive(), await service.listQueues())
  try {
    await queue.send({ body: 1 })
  } catch (e) {
    trace.push(e.message)
  }
  await service.close()
  trace.push(await service.listQueues())
  console.log(JSON.stringify(trace))
} finally {
  clearTimeout(keepAlive)
  await service.close()
}
