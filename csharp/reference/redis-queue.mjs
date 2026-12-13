import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createProvider } from '@molecule/api-queue-redis'

const raw = await readStdin(process.stdin)
const address = (process.env.MOLECULE_TEST_REDIS ?? '127.0.0.1:6379').split(':')
const redisUrl = 'redis://127.0.0.1:' + address.at(-1)

if (!raw.startsWith('{')) {
  const prefix = raw
  assert.match(prefix, /^csq-[a-f0-9]{32}$/)
  const provider = createProvider({ url: redisUrl, prefix })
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
  process.exit(0)
}

const { mode, prefix, defaultQueue, legacyQueue, permFailQueue, closedPort } = JSON.parse(raw)

if (mode === 'unreachable') {
  const down = createProvider({ host: '127.0.0.1', port: closedPort || 1 })
  const q = down.queue('down')
  await down.close()
  let message = null
  try {
    await q.send({ body: 1 })
  } catch (e) {
    message = e.message
  }
  console.log(JSON.stringify({ message }))
  process.exit(0)
}

assert.match(prefix, /^csq-[a-f0-9]{32}$/)
assert.match(defaultQueue, /^def-[a-f0-9]{32}$/)
const limit = setTimeout(() => process.exit(3), 25000)

// 1. Default prefix ("molecule:queue:") interop with BullMQ
const defaultProvider = createProvider({ url: redisUrl })
const provider = createProvider({ url: redisUrl, prefix })
try {
  const dq = defaultProvider.queue(defaultQueue)
  const fromCs = await dq.receive({ maxMessages: 1 })
  assert.equal(fromCs.length, 1)
  await fromCs[0].ack()
  await dq.send({
    id: 'from-node-default',
    body: { ok: true, src: 'bullmq' },
    attributes: { v: 1 },
  })

  // 2. Legacy non-envelope job decoding
  const lq = provider.queue(legacyQueue)
  const legacyItems = await lq.receive({ maxMessages: 1 })
  assert.equal(legacyItems.length, 1)
  const legacyDecoded = {
    id: legacyItems[0].id,
    body: legacyItems[0].body,
    hasAttributes: legacyItems[0].attributes !== undefined,
  }
  await legacyItems[0].ack()

  // 3. receive with maxMessages <= 0, empty sendBatch, deleteQueue on unseen queue
  assert.deepEqual(await lq.receive({ maxMessages: 0 }), [])
  assert.deepEqual(await lq.receive({ maxMessages: -5 }), [])
  assert.deepEqual(await lq.sendBatch([]), [])
  await provider.deleteQueue('unseen-queue-' + prefix.slice(4, 12))

  // 4. Permanent failure after 3 attempts moves job into failed ZSET
  const fq = provider.queue(permFailQueue)
  await fq.send({ id: 'doom', body: 'boom' })
  let attempts = 0
  let resolveFail
  const failDone = new Promise((r) => (resolveFail = r))
  const unsubFail = fq.subscribe(async () => {
    attempts++
    if (attempts === 3) resolveFail()
    throw new Error('always-fails')
  })
  await failDone
  for (let i = 0; i < 60 && (await fq.size()) > 0; i++) await delay(50)
  unsubFail()

  console.log(
    JSON.stringify({
      defaultFromCs: { id: fromCs[0].id, body: fromCs[0].body, attributes: fromCs[0].attributes },
      legacyDecoded,
      permFailAttempts: attempts,
    }),
  )
} finally {
  await defaultProvider.close()
  await provider.close()
  clearTimeout(limit)
}
