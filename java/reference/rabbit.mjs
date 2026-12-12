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
  assert.equal(await q.size(), 2)
} finally {
  await provider.close()
}
