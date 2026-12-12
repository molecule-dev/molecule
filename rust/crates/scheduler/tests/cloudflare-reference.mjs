import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const provider = createProvider()
let begin, unblock
const entered = new Promise((resolve) => {
  begin = resolve
})
const release = new Promise((resolve) => {
  unblock = resolve
})
const intervalMs = 3_600_000
let attempts = 0

provider.schedule({
  name: 'rust-blocking',
  intervalMs,
  async handler() {
    attempts++
    if (attempts > 1) return
    begin()
    await release
    throw new Error('rust-private-error')
  },
})
provider.schedule({ name: 'rust-following', intervalMs, async handler() {} })
provider.schedule({ name: 'rust-disabled', intervalMs, enabled: false, async handler() {} })

function report(statuses) {
  return statuses.map((status) => ({
    name: status.name,
    isRunning: status.isRunning,
    enabled: status.enabled,
    nextRunAt: status.nextRunAt,
    lastError: status.lastError,
    totalRuns: status.totalRuns,
    totalFailures: status.totalFailures,
    hasLastRun: status.lastRunAt !== null,
    hasDuration: status.durationMs !== null,
    hasLastSuccess: status.lastSuccessAt !== null,
  }))
}

const inactive = report(await provider.runDueTasks())
provider.start()
const active = provider.runDueTasks()
await entered
const overlapping = report(await provider.runDueTasks())
provider.stop()
const stopped = report(await provider.runDueTasks())
unblock()
const completed = report(await active)
provider.start()
const resumed = report(await provider.runDueTasks())
assert.equal(provider.unschedule('rust-blocking'), true)
assert.equal(provider.unschedule('rust-blocking'), false)
assert.equal(provider.getStatus('rust-blocking'), null)
provider.stop()
process.stdout.write(JSON.stringify({ inactive, overlapping, stopped, completed, resumed }))
