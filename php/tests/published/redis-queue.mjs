import { createProvider } from '@molecule/api-queue-redis'
const [name, mode] = process.argv.slice(2)
const url = process.env.REDIS_URL
if (
  !/^contract-[a-f0-9]+$/.test(name) ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
)
  throw new Error('Loopback test only')
const p = createProvider({ url })
const q = p.queue(name)
try {
  await p.ping()
  if (mode === 'produce') {
    await q.sendBatch([
      { id: 'first', body: 1 },
      { id: 'second', body: { ok: true }, attributes: { source: 'node' } },
    ])
    await q.send({ deduplicationId: 'second', body: 'duplicate' })
  } else if (mode === 'work') {
    const received = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Worker timeout')), 10000)
      q.subscribe(async (item) => {
        clearTimeout(timeout)
        resolve([item.id, item.body, item.attributes, item.receiveCount])
      })
    })
    console.log(JSON.stringify(received))
  } else if (mode === 'purge') await q.purge()
  const rows = await q.receive()
  if (mode === 'consume') for (const row of rows) await row.ack()
  if (mode !== 'work')
    console.log(
      JSON.stringify({
        items: rows.map((m) => [
          m.id,
          m.receiptHandle,
          m.body,
          m.attributes ?? null,
          m.receiveCount,
          m.sentTimestamp.toISOString(),
        ]),
        size: await q.size(),
        names: await p.listQueues(),
      }),
    )
} finally {
  await p.close()
}
