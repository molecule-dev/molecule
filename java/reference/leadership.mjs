import {
  createPostgresLockFactory,
  createProvider,
} from '@molecule/api-instance-leadership-postgresql'
import { bond } from '@molecule/api-bond'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { strict as assert } from 'node:assert'
bond('logger', {
  info() {},
  debug() {},
  warn() {},
  error(error) {
    throw new Error(error)
  },
})
if (process.argv[2]) {
  const session = await createPostgresLockFactory({ lockId: Number(process.argv[2]) })()
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      if (line === 'exit') break
      assert.equal(line, 'try')
      console.log(await session.tryLock())
    }
  } finally {
    await session.release()
    process.stdin.destroy()
  }
} else {
  const rows = []
  let lose,
    attempts = 0
  const api = createProvider({
    retryMs: 1,
    createSession: async () => ({
      onLost: (f) => {
        lose = f
      },
      tryLock: async () => ++attempts > 1,
      release: async () => rows.push('release'),
    }),
  })
  function snapshot() {
    rows.push(api.state(), api.isLeader())
  }
  snapshot()
  const callbacks = {
    onAcquired: () => rows.push('acquired'),
    onLost: () => {
      snapshot()
      rows.push('lost')
    },
  }
  api.acquire(callbacks)
  api.acquire(callbacks)
  async function wait() {
    for (let i = 0; i < 100 && !api.isLeader(); i++) await delay(10)
    assert.ok(api.isLeader())
    snapshot()
  }
  await wait()
  lose()
  await wait()
  await api.release()
  api.acquire(callbacks)
  snapshot()
  rows.push(attempts)
  try {
    await createPostgresLockFactory({ lockId: 0, connectionString: '' })()
  } catch (e) {
    rows.push(e.message)
  }
  console.log(JSON.stringify(rows))
}
