import { createProvider } from '@molecule/api-queue-redis'
const [name, mode] = process.argv.slice(2)
const provider = createProvider()
const queue = provider.queue(name)
try {
  if (mode === 'exchange') {
    const first = await queue.receive()
    const peek = await queue.receive()
    const seen = first.map(({ id, body, attributes, receiveCount }) => [
      id,
      body,
      attributes,
      receiveCount,
    ])
    for (const msg of first) await msg.ack()
    const sent = await queue.sendBatch([
      { body: 'first', id: 'node-first' },
      { body: { hello: '世界' }, attributes: { flag: false }, id: 'node-second' },
    ])
    console.log(JSON.stringify({ seen, peek: peek.map((item) => item.id), sent }))
  } else {
    const received = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('missing delayed message')), 7000)
      queue.subscribe(async (msg) => {
        clearTimeout(timer)
        resolve([msg.id, msg.body, msg.attributes, msg.receiveCount])
      })
    })
    console.log(JSON.stringify(received))
  }
} finally {
  await provider.close()
}
