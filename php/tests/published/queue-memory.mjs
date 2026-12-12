import { createProvider } from '@molecule/api-queue-memory'
const p = createProvider({ handlerFailureRedeliveryDelaySeconds: 0 })
const result = []
const q = await p.createQueue('main', {
  fifo: true,
  deadLetterQueue: { name: 'dead', maxReceiveCount: 1 },
})
result.push((await p.createQueue('main')) === q)
result.push(
  await q.sendBatch([
    { id: 'a', body: 1, groupId: 'g', deduplicationId: 'abc' },
    { id: 'b', body: 2, groupId: 'g', deduplicationId: 'abc' },
    { id: 'c', body: 3, groupId: 'g' },
    { id: 'd', body: 4, groupId: 'h' },
  ]),
)
const leased = await q.receive()
result.push(leased.map((m) => m.id))
await leased[0].nack()
await leased[1].ack()
result.push(
  await q.receive(),
  (await q.receive()).map((m) => m.id),
)
result.push((await p.queue('dead').receive()).map((m) => [m.id, m.body]))
const expired = await p.createQueue('expired', { messageRetentionSeconds: 0 })
await expired.send({ body: 1 })
result.push(await expired.receive(), await expired.size())
await p.deleteQueue('main')
try {
  await q.send({ body: 0 })
} catch (e) {
  result.push(e.message)
}
const jobs = p.queue('jobs')
await jobs.send({ body: 'task' })
let done
const finished = new Promise((resolve) => {
  done = resolve
})
const stop = jobs.subscribe(async (m) => {
  result.push([m.body, m.receiveCount])
  if (m.receiveCount === 1) throw new Error('retry')
  done()
})
await finished
await new Promise((r) => setImmediate(r))
stop()
result.push(await jobs.size(), await p.listQueues())
await p.close()
result.push(await p.listQueues())
process.stdout.write(JSON.stringify(result))
