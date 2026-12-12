import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-queue-rabbitmq'
const name = readFileSync(0, 'utf8')
assert.match(name, /^cs-test-[a-f0-9]{32}$/)
const url = process.env.MOLECULE_TEST_RABBITMQ ?? 'amqp://127.0.0.1:5672'
const provider = await createProvider({ url })
try {
  const queue = provider.queue(name)
  assert.equal(await queue.size(), 2)
  const normalize = (items) =>
    items.map(({ id, body, attributes, receiveCount, receiptHandle }) => {
      assert.match(receiptHandle, /^\d+$/)
      return { id, body, attributes, receiveCount }
    })
  const messages = await queue.receive()
  const initial = normalize(messages)
  assert.equal(messages.length, 2)
  assert.equal(await queue.size(), 0)
  await messages[0].nack()
  await messages[0].ack()
  await messages[1].ack()
  const replay = await queue.receive({ maxMessages: 1 })
  assert.equal(replay.length, 1)
  await replay[0].ack()
  const ids = await queue.sendBatch(initial)
  console.log(JSON.stringify({ initial, ids, replay: normalize(replay) }))
} finally {
  await provider.close()
}
