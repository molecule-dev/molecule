import { createProvider } from '@molecule/api-queue-rabbitmq'
const name = process.argv[2]
const mq = await createProvider({ url: process.env.RABBITMQ_URL })
const q = await mq.createQueue(name, { messageRetentionSeconds: 60 })
const view = (m) => [m.id, m.body, m.attributes, m.receiveCount, m.sentTimestamp ?? null]
try {
  const initial = await q.size()
  const [a, b] = await q.receive({ maxMessages: 2 })
  await a.nack()
  await a.ack()
  await b.ack()
  const [redelivered] = await q.receive()
  await redelivered.ack()
  const messages = [a, b].map(({ id, body, attributes }) => ({ id, body, attributes }))
  const ids = await q.sendBatch(messages)
  const deadline = Date.now() + 3000
  while ((await q.size()) !== 2 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10))
  console.log(
    JSON.stringify({
      initial,
      ids,
      messages: [a, b, redelivered].map(view),
      queues: await mq.listQueues(),
      size: await q.size(),
    }),
  )
} finally {
  await mq.close()
}
