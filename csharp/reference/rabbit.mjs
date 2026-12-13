import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createProvider } from '@molecule/api-queue-rabbitmq'

const raw = await readStdin(process.stdin)
const url = process.env.MOLECULE_TEST_RABBITMQ ?? 'amqp://127.0.0.1:5672'

if (!raw.startsWith('{')) {
  const name = raw
  assert.match(name, /^cs-test-[a-f0-9]{32}$/)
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
  process.exit(0)
}

const { workQueue, dlqQueue, rawQueue, delayQueue } = JSON.parse(raw)
for (const q of [workQueue, dlqQueue, rawQueue, delayQueue]) {
  assert.match(q, /^cs-test-[a-f0-9]{32}(?:-(?:work|dlq|raw|delay))?$/)
}
const provider = await createProvider({ url, prefetch: 2 })
try {
  await provider.ping()

  // Raw non-JSON body + AMQP timestamp published by C#
  const rawQ = provider.queue(rawQueue)
  const rawReceived = await rawQ.receive({ maxMessages: 1 })
  assert.equal(rawReceived.length, 1)
  await rawReceived[0].ack()
  const rawSummary = {
    id: rawReceived[0].id,
    body: rawReceived[0].body,
    sentTimestamp: rawReceived[0].sentTimestamp?.toISOString() ?? null,
    receiveCount: rawReceived[0].receiveCount,
  }

  // CreateQueue options (retention, maxMessageSize, deadLetterQueue) + listQueues
  await provider.createQueue(dlqQueue)
  const work = await provider.createQueue(workQueue, {
    messageRetentionSeconds: 60,
    maxMessageSize: 1048576,
    deadLetterQueue: { name: dlqQueue, maxReceiveCount: 2 },
  })
  const listed = (await provider.listQueues()).slice().sort()

  // Subscribe: auto-ack, settle-once, requeue-once on throw, DLQ on 2nd fail
  const events = []
  let resolveDone
  const done = new Promise((r) => (resolveDone = r))
  const unsub = work.subscribe(
    async (msg) => {
      events.push({ id: msg.id, body: msg.body })
      if (msg.id === 'auto') return
      if (msg.id === 'settle-once') {
        await msg.ack()
        await msg.nack()
        await msg.ack()
        return
      }
      if (msg.id === 'poison') {
        if (events.filter((e) => e.id === 'poison').length === 2) resolveDone()
        throw new Error('poison')
      }
    },
    { maxMessages: 1 },
  )
  await delay(100)
  await work.send({ id: 'auto', body: { ok: true } })
  await work.send({ id: 'settle-once', body: 'manual' })
  await work.send({ id: 'poison', body: 'bad' })
  await Promise.race([
    done,
    delay(8000).then(() => {
      throw new Error('subscribe timed out')
    }),
  ])
  await delay(150)
  unsub()
  await delay(100)
  // After unsubscribe, newly published message stays queued
  await work.send({ id: 'after-unsub', body: 'waiting' })
  await delay(150)
  assert.equal(await work.size(), 1)
  const leftover = await work.receive({ maxMessages: 1 })
  assert.equal(leftover.length, 1)
  await leftover[0].ack()

  // Check DLQ received the poison message with x-death receiveCount
  const dlq = provider.queue(dlqQueue)
  let dead = []
  for (let i = 0; i < 40 && dead.length === 0; i++) {
    dead = await dlq.receive({ maxMessages: 1 })
    if (dead.length === 0) await delay(50)
  }
  assert.equal(dead.length, 1)
  await dead[0].ack()
  const dlqSummary = {
    id: dead[0].id,
    body: dead[0].body,
    receiveCount: dead[0].receiveCount,
  }

  // Delayed delivery
  const delayed = await provider.createQueue(delayQueue)
  await delayed.send({ id: 'late', body: 'arrived', delaySeconds: 0.3 })
  assert.equal((await delayed.receive({ maxMessages: 1 })).length, 0)
  let arrived = []
  for (let i = 0; i < 40 && arrived.length === 0; i++) {
    await delay(50)
    arrived = await delayed.receive({ maxMessages: 1 })
  }
  assert.equal(arrived.length, 1)
  await arrived[0].ack()
  const delaySummary = { id: arrived[0].id, body: arrived[0].body }

  console.log(
    JSON.stringify({
      rawSummary,
      listed,
      events,
      dlqSummary,
      delaySummary,
      leftoverId: leftover[0].id,
    }),
  )
} finally {
  await provider.close()
}
