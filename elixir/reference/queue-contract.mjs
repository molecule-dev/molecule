import * as api from '@molecule/api-queue'
import { bond } from '@molecule/api-bond'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
const [kind, name] = process.argv.slice(2)
const { createProvider } = await import('@molecule/api-queue-' + kind)
bond('logger', { warn() {}, debug() {}, info() {}, error() {} })
const out = {}
assert(!api.hasProvider())
try {
  api.getProvider()
} catch (e) {
  out.missing = e.message
}
const memory = kind === 'memory'
const p = await createProvider(
  memory
    ? { handlerFailureRedeliveryDelaySeconds: 0 }
    : { url: 'amqp://guest:guest@127.0.0.1:5672' },
)
api.setProvider(p)
assert(api.hasProvider() && api.getProvider() === p)
const project = ({ id, body, attributes, receiveCount }) => ({ id, body, attributes, receiveCount })
try {
  const q = await p.createQueue(
    name,
    memory ? { fifo: true, deadLetterQueue: { name: name + '-dead', maxReceiveCount: 2 } } : {},
  )
  assert.equal(q.name, api.queue(name).name)
  const a = {
    id: 'a',
    body: { ok: true },
    groupId: 'one',
    deduplicationId: 'd',
    attributes: { attempt: 1, tag: 'local', ready: true },
  }
  out.id = await api.send(name, a)
  if (memory) out.duplicate = await api.send(name, { ...a, id: 'duplicate' })
  out.batch = await q.sendBatch([
    { id: 'b', body: 'second', groupId: 'one' },
    { id: 'c', body: [3], groupId: 'two' },
  ])
  // The AMQP client enqueues publishes before the broker exposes their count.
  out.size = await q.size()
  for (let attempt = 0; !memory && out.size < 3 && attempt < 100; attempt++) {
    await delay(10)
    out.size = await q.size()
  }
  assert.equal(out.size, 3)
  const first = await api.receive(name, { maxMessages: 2 })
  out.initial = first.map(project)
  out.pending = await q.size()
  await first[0].nack()
  await first[1].ack()
  const [retry] = await q.receive({ maxMessages: 1 })
  out.retry = project(retry)
  await first[0].ack()
  await retry.nack()
  const remaining = await q.receive()
  out.remaining = remaining.map(project)
  for (const row of remaining) await row.ack()
  if (memory) {
    const [dead] = await api.receive(name + '-dead')
    out.dead = project(dead)
    await dead.ack()
  }
  out.names = await p.listQueues()
  await q.purge()
  out.empty = await q.size()
  let stop
  out.sub = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('subscriber timeout')), 3000)
    let attempts = 0
    stop = api.subscribe(name, async (m) => {
      if (++attempts === 1) throw Error('retry')
      clearTimeout(timer)
      resolve([attempts, project(m)])
    })
    q.send({ id: 'job', body: 'work' }).catch(reject)
  })
  stop()
  await delay(50)
  out.after = await q.size()
  await p.deleteQueue(name)
  if (memory) {
    try {
      await q.send({ body: 'closed' })
    } catch (e) {
      out.closed = e.message
    }
    out.deleted = await q.receive()
    const delayed = await p.createQueue(name, { visibilityTimeout: 0.01 })
    await delayed.send({ id: 'timer', body: 3, delaySeconds: 0.025 })
    out.early = await delayed.receive()
    const waiting = delayed.receive({ waitTimeSeconds: 1 })
    const keep = setTimeout(() => {}, 1500)
    const [row] = await waiting
    await delay(30)
    const [again] = await delayed.receive()
    await row.ack()
    out.wait = [project(row), project(again), await delayed.size()]
    await again.ack()
    clearTimeout(keep)
    const expired = await p.createQueue('expired', { messageRetentionSeconds: 0 })
    await expired.send({ body: 1 })
    out.expired = await expired.receive()
  }
} finally {
  await p.close()
}
console.log(JSON.stringify(out))
