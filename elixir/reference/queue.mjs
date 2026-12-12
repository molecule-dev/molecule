import { createProvider } from '@molecule/api-queue-rabbitmq'

const broker = await createProvider({ url: 'amqp://guest:guest@127.0.0.1:5672' })
try {
  const queue = broker.queue(process.argv[2])
  const [message] = await queue.receive({ maxMessages: 1 })
  console.log(JSON.stringify(message.body))
  await message.ack()
  await queue.send({ body: { producer: 'npm' } })
} finally {
  await broker.close()
}
