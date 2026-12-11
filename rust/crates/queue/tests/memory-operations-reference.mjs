import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]))
const provider = createProvider()
const delivery = ({ id, body, receiveCount }) => ({ id, body, receiveCount })

try {
  const oldest = provider.queue('rust-oldest')
  const fifo = await provider.createQueue('rust-fifo', { fifo: true })
  assert.equal(await provider.createQueue('rust-fifo', { fifo: false }), fifo)
  const initialQueues = await provider.listQueues()
  const messages = [
    { id: 'rust-a1', body: 'rust-first', groupId: 'rust-a', deduplicationId: 'rust-dedup-a' },
    { id: 'rust-a2', body: 'rust-second', groupId: 'rust-a' },
    { id: 'rust-b1', body: 'rust-third', groupId: 'rust-b' },
    {
      id: 'rust-duplicate',
      body: 'rust-ignored',
      groupId: 'rust-a',
      deduplicationId: 'rust-dedup-a',
    },
  ]
  const ids = await fifo.sendBatch(messages)
  const initialSize = await fifo.size()
  const first = await fifo.receive({ maxMessages: 2 })
  assert.equal(first.length, 2)
  const leased = first.map(delivery)
  await first[0].ack()
  await first[1].nack()
  const next = await fifo.receive({ maxMessages: 2 })
  assert.equal(next.length, 2)
  const redelivery = next.map(delivery)
  await fifo.purge()
  await next[0].ack()
  const purgedSize = await fifo.size()
  const afterPurge = await fifo.receive()

  await provider.deleteQueue('rust-oldest')
  assert.deepEqual(await oldest.receive(), [])
  await assert.rejects(oldest.send({ body: 'rust-stale' }), /closed/)
  const reopened = provider.queue('rust-oldest')
  assert.notEqual(reopened, oldest)
  const finalQueues = await provider.listQueues()
  await provider.close()
  assert.deepEqual(await provider.listQueues(), [])
  assert.deepEqual(await fifo.receive(), [])
  await assert.rejects(fifo.send({ body: 'rust-stale' }), /closed/)
  const fresh = provider.queue('rust-fifo')
  assert.notEqual(fresh, fifo)
  assert.equal(await fresh.size(), 0)
  await fresh.send({ id: 'rust-after-close', body: 'rust-fresh' })
  const afterClose = (await fresh.receive()).map(delivery)
  process.stdout.write(
    JSON.stringify({
      initialQueues,
      ids,
      initialSize,
      leased,
      redelivery,
      purgedSize,
      afterPurge,
      finalQueues,
      afterClose,
    }),
  )
} finally {
  await provider.close()
}
