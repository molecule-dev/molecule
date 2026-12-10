import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const provider = createProvider({ timezone: 'America/New_York' })
let calls = 0
async function rejected(action) {
  try {
    await action()
    return false
  } catch {
    return true
  }
}
async function snapshot() {
  const [job] = await provider.list()
  return {
    status: job.status,
    cron: job.cron,
    name: job.name,
    runCount: job.runCount,
    hasLastRun: job.lastRun !== undefined,
    nextRun: job.nextRun?.toISOString().slice(5) ?? null,
  }
}
try {
  const id = await provider.schedule(
    'rust-yearly',
    '0 0 1 JAN *',
    async () => {
      calls++
      if (calls === 2) throw new Error('rust-synthetic-handler-error')
    },
    { runOnInit: true, maxRuns: 2 },
  )
  const initialized = await snapshot()
  const handlerFailed = await rejected(() => provider.runNow(id))
  const completed = await snapshot()
  await provider.pause(id)
  const paused = await snapshot()
  const capped = await rejected(() => provider.runNow(id))
  await provider.resume(id)
  const resumed = await snapshot()
  await provider.cancel(id)
  const missing = await rejected(() => provider.pause(id))
  const invalid = await rejected(() => provider.schedule('rust-invalid', 'invalid', async () => {}))
  const remaining = (await provider.list()).length
  process.stdout.write(
    JSON.stringify({
      initialized,
      handlerFailed,
      completed,
      paused,
      capped,
      resumed,
      missing,
      invalid,
      remaining,
      calls,
    }),
  )
} finally {
  await provider.close()
}
