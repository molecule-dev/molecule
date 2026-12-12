import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [entry, taskName, configuredClass] = process.argv.slice(2)
const { createPostgresTaskRunLock, createProvider } = await import(pathToFileURL(entry).href)
const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
if (
  !connectionString ||
  !decodeURIComponent(new URL(connectionString).pathname).startsWith('/rust-')
) {
  throw new Error('Configure a rust-prefixed test database')
}
const lock = createPostgresTaskRunLock({ connectionString, lockClassId: Number(configuredClass) })
const reply = (status) => process.stdout.write(`${status}\n`)
let finish
let pending
try {
  for await (const command of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (command === 'hold') {
      const released = new Promise((resolve) => (finish = resolve))
      pending = lock
        .runExclusive(taskName, async () => {
          reply('held')
          await released
        })
        .then((ran) => {
          if (!ran) reply('skipped')
          return ran
        })
    } else if (command === 'release') {
      finish()
      reply((await pending) ? 'released' : 'skipped')
    } else if (command === 'attempt') {
      reply((await lock.runExclusive(taskName, async () => {})) ? 'ran' : 'skipped')
    } else if (command === 'failure-policies') {
      const connect = async () => {
        throw new Error('rust test connection unavailable')
      }
      const safe = createPostgresTaskRunLock({ connectionString, connect })
      const fallback = createPostgresTaskRunLock({
        connectionString,
        connect,
        runUncoordinatedOnLockError: true,
      })
      const outcomes = []
      const run = async () => {}
      outcomes.push((await safe.runExclusive(taskName, run)) ? 'unexpected' : 'skipped')
      outcomes.push((await fallback.runExclusive(taskName, run)) ? 'ran' : 'unexpected')
      await safe.close()
      await fallback.close()
      outcomes.push((await fallback.runExclusive(taskName, run)) ? 'unexpected' : 'closed')
      reply(outcomes.join(','))
    } else if (command === 'scheduler-lifecycle') {
      const scheduler = createProvider({
        connectionString,
        lockClassId: Number(configuredClass),
        staggerMs: 0,
      })
      const name = `${taskName}-timer`
      scheduler.schedule({ name, intervalMs: 500, handler: async () => {} })
      try {
        for (const total of [1, 2]) {
          scheduler.start()
          while (scheduler.getStatus(name).totalRuns < total) await setTimeout(5)
          const status = scheduler.getStatus(name)
          assert.equal(status.totalRuns, total)
          assert.equal(status.totalFailures, 0)
          assert.equal(status.lastError, null)
          assert.ok(status.lastSuccessAt && status.nextRunAt)
          scheduler.stop()
          assert.equal(scheduler.getStatus(name).nextRunAt, null)
        }
        assert.equal(scheduler.unschedule(name), true)
        assert.deepEqual(scheduler.getAllStatuses(), [])
        reply('restarted')
      } finally {
        scheduler.stop()
      }
    }
  }
} catch (_error) {
  // The parent only needs a failed exit status. Do not print connection details.
  process.exitCode = 1
} finally {
  finish?.()
  await lock.close()
}
