import { createProvider } from '@molecule/api-queue-rabbitmq'
const name = process.argv[2]
const url = new URL(process.env.RABBITMQ_URL)
if (url.pathname === '/' || !url.pathname) url.pathname = '/%2F'
const provider = await createProvider({ url: url.href })
try {
  const queue = provider.queue(name)
  const [delivery] = await queue.receive()
  const { id, body, attributes, receiveCount } = delivery
  await delivery.ack()
  await queue.send({ id: 'node', body, attributes })
  console.log(JSON.stringify({ id, body, attributes, receiveCount }))
} finally {
  await provider.close()
}
