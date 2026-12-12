import amqp from 'amqplib'
import { setTimeout as delay } from 'node:timers/promises'
import { createProvider } from '@molecule/api-queue-rabbitmq'
import { strict as assert } from 'node:assert'
const name = process.argv[2]
const provider = await createProvider()
try {
  const q = provider.queue(name)
  const [item] = await q.receive({ maxMessages: 1 })
  assert.equal(item.id, 'from-java')
  assert.deepEqual(item.attributes, { origin: 'java', version: 2 })
  assert.deepEqual(item.body, { message: 'café' })
  await item.ack()
  assert.equal(await q.size(), 0)
  assert.deepEqual(
    await q.sendBatch([
      { id: 'first', body: 1, attributes: { source: 'node' } },
      { id: 'second', body: 2 },
    ]),
    ['first', 'second'],
  )
  // The published sender uses an ordinary AMQP channel. sendBatch returning
  // means both frames were written, not that the broker has routed both.
  // Wait on a separate channel before checking the provider's size result.
  const observer = await amqp.connect(process.env.RABBITMQ_URL)
  try {
    const channel = await observer.createChannel()
    const deadline = performance.now() + 3000
    let count = (await channel.checkQueue(name)).messageCount
    while (count < 2 && performance.now() < deadline) {
      await delay(10)
      count = (await channel.checkQueue(name)).messageCount
    }
    assert.equal(count, 2)
  } finally {
    await observer.close()
  }
  assert.equal(await q.size(), 2)
} finally {
  await provider.close()
}
