import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const [entry, taskName] = process.argv.slice(2)
const { createPostgresTaskRunLock } = await import(pathToFileURL(entry).href)
const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
if (
  !connectionString ||
  !decodeURIComponent(new URL(connectionString).pathname).startsWith('/rust-')
) {
  throw new Error('Configure a rust-prefixed test database')
}
const lock = createPostgresTaskRunLock({ connectionString })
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
    }
  }
} catch (_error) {
  // The parent only needs a failed exit status. Do not print connection details.
  process.exitCode = 1
} finally {
  finish?.()
  await lock.close()
}
