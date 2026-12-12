import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createProvider } from '@molecule/api-queue-redis'
const prefix = readFileSync(0, 'utf8')
assert.match(prefix, /^csq-[a-f0-9]{32}$/)
const address = (process.env.MOLECULE_TEST_REDIS ?? '127.0.0.1:6379').split(':')
const provider = createProvider({ url: 'redis://127.0.0.1:' + address.at(-1), prefix })
const limit = setTimeout(() => process.exit(3), 25000)
try {
  const queue = await provider.createQueue('messages')
  const names = await provider.listQueues()
  assert.equal(await queue.size(), 2)
  const initial = await queue.receive()
  assert.equal(initial.length, 2)
  const peek = await queue.receive()
  for (const entry of [...peek, ...initial]) {
    assert.equal(typeof entry.ack, 'function')
    assert.equal(typeof entry.nack, 'function')
  }
  assert.deepEqual(JSON.parse(JSON.stringify(peek)), JSON.parse(JSON.stringify(initial)))
  for (const delivery of initial) await delivery.nack()
  assert.equal(await queue.size(), 2)
  for (const delivery of initial) await delivery.ack()
  assert.equal(await queue.size(), 0)
  const batch = [
    { id: 'one', body: { text: 'hello 😊' }, attributes: { tag: 2, ok: true } },
    { id: 'one', body: 'ignored' },
    { deduplicationId: 'two', body: ['world', 2] },
  ]
  const ids = await queue.sendBatch(batch)
  const next = await queue.receive()
  assert.equal(next.length, 2)
  const probe = provider.queue('probe')
  const history = []
  const times = []
  let resolve
  const done = new Promise((r) => (resolve = r))
  const unsubscribe = probe.subscribe(async (delivery) => {
    history.push([delivery.id, delivery.body, delivery.receiveCount])
    times.push(performance.now())
    if (delivery.receiveCount < 3) await delivery.nack()
    else resolve()
  })
  await done
  assert.ok(times[1] - times[0] >= 950)
  assert.ok(times[2] - times[1] >= 1900)
  for (let i = 0; i < 60 && (await probe.size()) > 0; i++) await delay(30)
  assert.equal(await probe.size(), 0)
  unsubscribe()
  await probe.send({ id: 'node', body: 'duplicate' })
  assert.equal(await probe.size(), 0)
  await provider.deleteQueue('probe')
  const reverse = provider.queue('probe')
  await reverse.send({ id: 'node', body: 'delivery' })
  assert.equal(await reverse.size(), 1)
  console.log(JSON.stringify({ initial, names, ids, next, history }))
} finally {
  await provider.close()
  clearTimeout(limit)
}
