import { bond } from '@molecule/api-bond'
import { createProvider } from '@molecule/api-cron-node-cron'
import assert from 'node:assert/strict'

const errorLogs = []
bond('logger', {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error(message, meta) {
    errorLogs.push({
      message,
      jobId: meta?.jobId ?? null,
      name: meta?.name ?? null,
      errorMessage: meta?.error instanceof Error ? meta.error.message : String(meta?.error ?? ''),
    })
  },
})

const Native = Date
const now = Date.parse('2026-03-04T10:01:07.000Z')
globalThis.Date = class extends Native {
  constructor(...a) {
    super(...(a.length ? a : [now]))
  }
  static now() {
    return now
  }
}
const rows = []
for (const expression of [
  'bad',
  '60 * * * *',
  '0 25 * * *',
  '*/10 * * * * *',
  '5 2 * * *',
  '30 12 * * MON',
  '0 0 1 * *',
]) {
  for (const options of [
    {},
    { runOnInit: true, maxRuns: 2 },
    { runOnInit: true, startDate: '2030-01-01' },
    { runOnInit: true, endDate: '2020-01-01' },
    { runOnInit: true, timezone: 'America/New_York', maxRuns: 1 },
  ]) {
    const p = createProvider({ timezone: 'UTC' })
    let id,
      executions = 0
    const states = []
    const row = { expression, options, states }
    rows.push(row)
    const normalize = (s) => s.replaceAll(id ?? 'missing', '$id')
    const snap = async (error) =>
      states.push({
        jobs: (await p.list()).map((j) => ({ ...j, id: normalize(j.id) })),
        executions,
        error,
      })
    try {
      id = await p.schedule(
        'job',
        expression,
        async () => {
          executions++
          if (executions === 3) throw Error('fixture')
        },
        options,
      )
      assert.match(id, /^[a-f0-9-]{36}$/)
      await snap()
      for (const method of [
        'pause',
        'runNow',
        'resume',
        'runNow',
        'runNow',
        'pause',
        'resume',
        'cancel',
        'resume',
        'pause',
        'runNow',
        'cancel',
      ]) {
        let error = null
        try {
          await p[method](id)
        } catch (e) {
          error = normalize(e.message)
        }
        await snap(error)
      }
    } catch (e) {
      if (id) throw e
      row.error = e.message
    } finally {
      await p.close()
    }
  }
}

// Extended cron expressions & invalid expressions under fixed clock
const extended = []
for (const expression of [
  '@yearly',
  '@annually',
  '@monthly',
  '@weekly',
  '@daily',
  '@midnight',
  '@hourly',
  '0 9 * JAN-MAR MON-FRI',
  '0 0 15W * *',
  '0 0 L * *',
  '0 0 L-3 * *',
  '0 0 LW * *',
  '0 0 * * 5L',
  '0 0 * * 1#2',
  '0 0 ? * 7',
  '0 22-2 * * *',
  '0 0 * NOV-FEB *',
  '0 0 31 2 *',
  '0 0 30 2 *',
  '0 0 31 4 *',
  '0 0 32 * *',
  '0 0 * 13 *',
  '0 0 * * 8',
  '0 0 15W-20 * *',
  '',
  '* * * *',
  '* * * * * * *',
]) {
  const p = createProvider({ timezone: 'UTC' })
  try {
    await p.schedule('ext', expression, async () => {})
    const [job] = await p.list()
    extended.push({ expression, nextRun: job.nextRun?.toISOString() ?? null, error: null })
  } catch (e) {
    extended.push({ expression, nextRun: null, error: e.message })
  } finally {
    await p.close()
  }
}

// Invalid timezone check
let invalidTimezoneThrows = false
{
  const p = createProvider({ timezone: 'UTC' })
  try {
    await p.schedule('tz', '* * * * *', async () => {}, { timezone: 'Mars/Olympus_Mons' })
  } catch {
    invalidTimezoneThrows = true
  } finally {
    await p.close()
  }
}

// Restore real clock for live scheduled-tick contract checks (run in parallel)
globalThis.Date = Native
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
errorLogs.length = 0

async function checkNoOverlap(noOverlap) {
  const p = createProvider({ timezone: 'UTC' })
  let running = 0
  let maxConcurrent = 0
  let calls = 0
  let releaseFirst
  const firstEntered = new Promise((r) => {
    releaseFirst = r
  })
  let holdDone
  const hold = new Promise((r) => {
    holdDone = r
  })
  try {
    await p.schedule(
      noOverlap ? 'no-overlap' : 'allow-overlap',
      '* * * * * *',
      async () => {
        calls++
        running++
        if (running > maxConcurrent) maxConcurrent = running
        releaseFirst()
        await hold
        running--
      },
      { noOverlap },
    )
    await firstEntered
    await sleep(1600)
    holdDone()
    await sleep(50)
    return { noOverlap, maxConcurrent, overlapped: maxConcurrent > 1, calls }
  } finally {
    await p.close()
  }
}

async function checkThrowingTick() {
  const p = createProvider({ timezone: 'UTC' })
  let calls = 0
  let statusAfterFirst = null
  let doneSecond
  const secondDone = new Promise((r) => {
    doneSecond = r
  })
  try {
    const id = await p.schedule('flaky', '* * * * * *', async () => {
      calls++
      if (calls === 1) throw new Error('transient')
      doneSecond()
    })
    while (calls < 1) await sleep(50)
    await sleep(50)
    statusAfterFirst = (await p.list())[0].status
    await secondDone
    const after = (await p.list())[0]
    const entry = errorLogs.find((e) => e.jobId === id) ?? null
    return {
      calls,
      statusAfterFirst,
      statusAfterSecond: after.status,
      runCount: after.runCount,
      logMessage: entry?.message ?? null,
      logName: entry?.name ?? null,
      logError: entry?.errorMessage ?? null,
      logJobIdMatches: entry?.jobId === id,
    }
  } finally {
    await p.close()
  }
}

async function checkMaxRuns() {
  const p = createProvider({ timezone: 'UTC' })
  let calls = 0
  let reachedTwo
  const twoDone = new Promise((r) => {
    reachedTwo = r
  })
  try {
    await p.schedule(
      'limited',
      '* * * * * *',
      async () => {
        calls++
        if (calls === 2) reachedTwo()
      },
      { maxRuns: 2 },
    )
    await twoDone
    await sleep(50)
    const [job] = await p.list()
    return {
      calls,
      status: job.status,
      runCount: job.runCount,
      hasNextRun: job.nextRun !== undefined,
    }
  } finally {
    await p.close()
  }
}

async function checkWindowTransitions() {
  const pStart = createProvider({ timezone: 'UTC' })
  const pEnd = createProvider({ timezone: 'UTC' })
  try {
    const startAt = Date.now() + 1400
    let startExecutedAt = null
    let startDone
    const gotStart = new Promise((r) => {
      startDone = r
    })
    await pStart.schedule(
      'delayed-start',
      '* * * * * *',
      async () => {
        if (startExecutedAt === null) {
          startExecutedAt = Date.now()
          startDone()
        }
      },
      { startDate: new Date(startAt) },
    )

    const endAt = Date.now() + 1300
    let endRuns = 0
    await pEnd.schedule(
      'ending-soon',
      '* * * * * *',
      async () => {
        endRuns++
      },
      { endDate: new Date(endAt) },
    )

    await gotStart
    // Wait until endDate has passed and next tick completes it
    let endJob = (await pEnd.list())[0]
    for (let i = 0; i < 40 && endJob.status !== 'completed'; i++) {
      await sleep(100)
      endJob = (await pEnd.list())[0]
    }
    return {
      ranAtOrAfterStart: startExecutedAt >= startAt,
      endStatus: endJob.status,
      endHasNextRun: endJob.nextRun !== undefined,
      endRanBeforeExpiry: endRuns >= 1,
    }
  } finally {
    await pStart.close()
    await pEnd.close()
  }
}

const [noOverlapTrue, noOverlapFalse, throwingTick, maxRunsScheduled, windowTransitions] =
  await Promise.all([
    checkNoOverlap(true),
    checkNoOverlap(false),
    checkThrowingTick(),
    checkMaxRuns(),
    checkWindowTransitions(),
  ])

console.log(
  JSON.stringify({
    rows,
    extended,
    invalidTimezoneThrows,
    live: {
      noOverlapTrue,
      noOverlapFalse,
      throwingTick,
      maxRunsScheduled,
      windowTransitions,
    },
  }),
)
