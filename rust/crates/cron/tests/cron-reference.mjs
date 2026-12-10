import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const provider = createProvider({ timezone: 'America/New_York' })
const hostTimezoneProvider = createProvider()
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
  const expiredId = await provider.schedule('rust-expired', '0 0 1 JAN *', async () => calls++, {
    runOnInit: true,
    endDate: '2020-01-01T00:00:00Z',
  })
  const expired = await snapshot()
  assert.equal(expired.status, 'completed')
  assert.equal(expired.runCount, 0)
  await provider.cancel(expiredId)
  const zones = []
  for (const timezone of [
    'america/new_york',
    'US/Eastern',
    'zulu',
    '+05',
    '+0500',
    '+05:30',
    '-03:30',
  ]) {
    const id = await provider.schedule('rust-zone', '0 0 1 JAN *', async () => {}, { timezone })
    const job = (await provider.list()).find((entry) => entry.id === id)
    zones.push(job.nextRun?.toISOString().slice(5) ?? null)
    await provider.cancel(id)
  }
  const invalidZones = []
  for (const timezone of ['+0', '+2400', '+05:60', '+05:', 'UTC+05:00', ' utc ']) {
    invalidZones.push(
      await rejected(() =>
        provider.schedule('rust-zone', '0 0 1 JAN *', async () => {}, { timezone }),
      ),
    )
  }
  const nicknames = []
  for (const expression of [
    '@yearly',
    '@annually',
    '@monthly',
    '@weekly',
    '@daily',
    '@midnight',
    '@hourly',
    ' @DAILY ',
  ]) {
    const id = await provider.schedule('rust-nickname', expression, async () => {}, {
      timezone: 'UTC',
    })
    const [job] = await provider.list()
    const next = job.nextRun
    nicknames.push({
      expression: job.cron,
      minute: next.getUTCMinutes(),
      second: next.getUTCSeconds(),
      ...(expression !== '@hourly' && { hour: next.getUTCHours() }),
      ...(expression === '@weekly' && { weekday: next.getUTCDay() }),
      ...(['@monthly', '@annually', '@yearly'].includes(expression) && { day: next.getUTCDate() }),
      ...(['@annually', '@yearly'].includes(expression) && { month: next.getUTCMonth() + 1 }),
    })
    await provider.cancel(id)
  }
  const invalidNicknames = []
  for (const expression of ['@reboot', '@biweekly', '@daily *']) {
    invalidNicknames.push(
      await rejected(() => provider.schedule('rust-nickname', expression, async () => {})),
    )
  }
  const wrappedRanges = []
  for (const [expression, read, allowed] of [
    ['59-1/2 * * * * *', (date) => date.getUTCSeconds(), [59, 1]],
    ['55-5/5 * * * *', (date) => date.getUTCMinutes(), [55, 0, 5]],
    ['0 22-2/2 * * *', (date) => date.getUTCHours(), [22, 0, 2]],
    ['0 0 29-3/2 * *', (date) => date.getUTCDate(), [29, 31, 2]],
    ['0 0 1 DEC-FEB *', (date) => date.getUTCMonth() + 1, [12, 1, 2]],
    ['0 0 1 NOVEMBER-FEBRUARY/2 *', (date) => date.getUTCMonth() + 1, [11, 1]],
    ['0 0 * * FRI-MON/2', (date) => date.getUTCDay(), [5, 0]],
    ['0 0 * * 6-7', (date) => date.getUTCDay(), [6, 0]],
  ]) {
    const id = await provider.schedule('rust-wrapped-range', expression, async () => {}, {
      timezone: 'UTC',
    })
    const [job] = await provider.list()
    assert.ok(allowed.includes(read(job.nextRun)), `Invalid next occurrence for ${expression}`)
    wrappedRanges.push({ expression: job.cron })
    await provider.cancel(id)
  }
  const remaining = (await provider.list()).length
  await hostTimezoneProvider.schedule('rust-host-zone', '0 0 1 JAN *', async () => {})
  const [hostTimezoneJob] = await hostTimezoneProvider.list()
  const hostTimezoneNext = hostTimezoneJob.nextRun?.toISOString().slice(5) ?? null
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
      expired,
      zones,
      invalidZones,
      nicknames,
      invalidNicknames,
      wrappedRanges,
      hostTimezoneNext,
      remaining,
      calls,
    }),
  )
} finally {
  await provider.close()
  await hostTimezoneProvider.close()
}
