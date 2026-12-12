import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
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

    const times = []
    const counts = []
    const thirdAttempt = Promise.withResolvers()
    const unsubscribe = queue.subscribe((entry) => {
      counts.push(entry.receiveCount)
      times.push(performance.now())
      if (counts.length === 3) thirdAttempt.resolve()
      throw new Error('rust-retry-fixture')
    })
    try {
      await queue.send({ id: 'rust-retry', body: 'rust-retry-fixture' })
      await thirdAttempt.promise
      const deadline = performance.now() + 2000
      while (performance.now() < deadline && (await queue.size()) > 0) await delay(20)
      assert.equal(await queue.size(), 0)
      assert.deepEqual(counts, [1, 2, 3])
      assert.ok(times[1] - times[0] >= 950)
      assert.ok(times[2] - times[1] >= 1900)
    } finally {
      unsubscribe()
    }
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
  process.stdout.write('Published Redis queue batch and retry checks passed\n')
} catch {
  process.stderr.write('Published Redis queue batch or retry check failed\n')
  process.exitCode = 1
}
