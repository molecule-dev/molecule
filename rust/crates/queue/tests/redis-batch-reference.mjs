import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

async function checkBatch() {
  const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
  const url = process.env.REDIS_URL
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
  const provider = createProvider({ url, prefix: `rust-batch-${randomUUID()}` })
  const name = 'rust-live-batch'
  try {
    const queue = provider.queue(name)
    assert.deepEqual(await queue.sendBatch([]), [])
    assert.deepEqual(
      await queue.sendBatch([
        { id: 'rust-first', body: 'rust-original' },
        { id: 'rust-first', body: 'rust-duplicate' },
        { id: 'rust-second', body: 'rust-next' },
      ]),
      ['rust-first', 'rust-first', 'rust-second'],
    )
    assert.equal(await queue.size(), 2)
    const delivered = await queue.receive({ maxMessages: 3 })
    const values = delivered.map(({ id, body }) => [id, body]).sort()
    assert.deepEqual(values, [
      ['rust-first', 'rust-original'],
      ['rust-second', 'rust-next'],
    ])
    for (const entry of delivered) await entry.ack()
    assert.equal(await queue.size(), 0)
  } finally {
    try {
      await provider.deleteQueue(name)
    } finally {
      await provider.close()
    }
  }
}

try {
  await checkBatch()
  process.stdout.write('Published Redis queue batch check passed\n')
} catch {
  process.stderr.write('Published Redis queue batch check failed\n')
  process.exitCode = 1
}
