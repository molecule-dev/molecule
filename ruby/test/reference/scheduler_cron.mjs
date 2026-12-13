import { registerHooks } from 'node:module'

const mockState = {
  queues: [],
  workers: [],
  kv: new Map(),
  schedulers: new Map(),
  upserts: [],
}
globalThis.__mockBullmq = mockState

const bullmqMockCode = `
const state = globalThis.__mockBullmq
export class Queue {
  constructor(name, opts) {
    this.name = name
    this.opts = opts
    this.closed = false
    this.client = Promise.resolve({
      get: async (k) => state.kv.get(k) ?? null,
      set: async (k, v) => { state.kv.set(k, String(v)); return 'OK' },
      del: async (k) => (state.kv.delete(k) ? 1 : 0),
    })
    state.queues.push(this)
  }
  on() {}
  async upsertJobScheduler(id, repeatOpts, template) {
    state.upserts.push({ id, repeatOpts, template })
    state.schedulers.set(id, { id, pattern: repeatOpts.pattern, next: 1767225600000 })
  }
  async removeJobScheduler(id) {
    return state.schedulers.delete(id)
  }
  async getJobScheduler(id) {
    return state.schedulers.get(id) ?? null
  }
  async close() { this.closed = true }
}
export class Worker {
  constructor(name, processor, opts) {
    this.name = name
    this.processor = processor
    this.opts = opts
    this.closed = false
    state.workers.push(this)
  }
  on() {}
  async close() { this.closed = true }
}
`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'bullmq') {
      return {
        shortCircuit: true,
        url: `data:text/javascript;base64,${Buffer.from(bullmqMockCode).toString('base64')}`,
      }
    }
    return nextResolve(specifier, context)
  },
})

const bondMod = await import('@molecule/api-bond')
const cfMod = await import('@molecule/api-scheduler-cloudflare')
const defMod = await import('@molecule/api-scheduler-default')
const pgMod = await import('@molecule/api-scheduler-postgresql')
const nodeCronMod = await import('@molecule/api-cron-node-cron')
const bullmqMod = await import('@molecule/api-cron-bullmq')

bondMod.bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

const capture = async (fn) => {
  try {
    return { ok: await fn() }
  } catch (e) {
    return { error: e.message }
  }
}

// --- 1. scheduler-cloudflare ---
const cf = cfMod.createProvider()
const cfRan = []
cf.schedule({
  name: 'ok',
  intervalMs: 1000,
  handler: async () => {
    cfRan.push('ok')
  },
})
cf.schedule({
  name: 'disabled',
  intervalMs: 1000,
  enabled: false,
  handler: async () => {
    cfRan.push('disabled')
  },
})
cf.schedule({
  name: 'boom',
  intervalMs: 1000,
  handler: async () => {
    cfRan.push('boom')
    throw new TypeError('secret detail')
  },
})
const cfBeforeStart = await cf.runDueTasks()
cf.start()
const cfStatuses = (await cf.runDueTasks()).map((s) => ({
  name: s.name,
  nextRunAt: s.nextRunAt,
  isRunning: s.isRunning,
  lastError: s.lastError,
  totalRuns: s.totalRuns,
  totalFailures: s.totalFailures,
  hasLastRun: Boolean(s.lastRunAt),
  hasLastSuccess: Boolean(s.lastSuccessAt),
  enabled: s.enabled,
}))
const cfUnscheduled = [cf.unschedule('ok'), cf.unschedule('missing')]
cf.stop()
const cfAfterStop = await cf.runDueTasks()
const cloudflareOut = { cfBeforeStart, cfRan, cfStatuses, cfUnscheduled, cfAfterStop }

// --- 2. scheduler-default ---
const defErrors = [
  await capture(() => defMod.createProvider({ staggerMs: -1 })),
  await capture(() =>
    defMod
      .createProvider({ staggerMs: 0 })
      .schedule({ name: 'bad', intervalMs: 0, handler: async () => {} }),
  ),
]
const defSched = defMod.createProvider({ staggerMs: 0 })
let defCount = 0
let defDone
const defWait = new Promise((r) => {
  defDone = r
})
defSched.schedule({
  name: 'tick',
  intervalMs: 60_000,
  handler: async () => {
    defCount += 1
    defSched.unschedule('tick')
    defDone()
  },
})
const waitFor = async (promise) => {
  const hold = setInterval(() => {}, 100)
  try {
    return await promise
  } finally {
    clearInterval(hold)
  }
}

const defBefore = defSched.getStatus('tick')
defSched.start()
await waitFor(defWait)
const defAfterUnschedule = defSched.getStatus('tick')
defSched.stop()
const defaultOut = { defErrors, defBefore, defCount, defAfterUnschedule }

// --- 3. scheduler-postgresql ---
const advisoryKeys = ['nightly-sweep', 'billing-sync', 'cleanup', 'emoji-🚀'].map(
  pgMod.advisoryKeyForTask,
)
const pgQueries = []
let lockGrant = true
const fakePgClient = {
  on() {},
  query: async (sql, params) => {
    pgQueries.push({ sql, params })
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: lockGrant }] }
    return { rows: [] }
  },
  end: async () => {},
}
const pgLock = pgMod.createPostgresTaskRunLock({
  connectionString: 'postgres://test/db',
  lockClassId: 8675311,
  connect: async () => fakePgClient,
})
let pgRuns = 0
const pgWon = await pgLock.runExclusive('nightly-sweep', async () => {
  pgRuns += 1
})
lockGrant = false
const pgSkipped = await pgLock.runExclusive('nightly-sweep', async () => {
  pgRuns += 1
})
await pgLock.close()

const pgMissingUrl = await capture(async () => {
  const prev = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  try {
    const l = pgMod.createPostgresTaskRunLock({})
    return await l.runExclusive('x', async () => {})
  } finally {
    if (prev !== undefined) process.env.DATABASE_URL = prev
  }
})

let pgProvRuns = 0
let pgProvDone
const pgProvWait = new Promise((r) => {
  pgProvDone = r
})
const pgProv = pgMod.createProvider({
  staggerMs: 0,
  lock: {
    runExclusive: async (_name, run) => {
      await run()
      return true
    },
    close: async () => {},
  },
})
pgProv.schedule({
  name: 'job',
  intervalMs: 60_000,
  handler: async () => {
    pgProvRuns += 1
    pgProvDone()
  },
})
pgProv.start()
await waitFor(pgProvWait)
await new Promise((r) => setTimeout(r, 15))
const pgStatus = pgProv.getStatus('job')
pgProv.stop()

const postgresOut = {
  advisoryKeys,
  pgQueries,
  pgRuns,
  pgWon,
  pgSkipped,
  pgMissingUrl,
  pgProvRuns,
  pgStatusSummary: {
    name: pgStatus.name,
    totalRuns: pgStatus.totalRuns,
    totalFailures: pgStatus.totalFailures,
    lastError: pgStatus.lastError,
    hasLastRun: Boolean(pgStatus.lastRunAt),
    enabled: pgStatus.enabled,
  },
}

// --- 4. cron-node-cron ---
const nc = nodeCronMod.createProvider({ timezone: 'UTC' })
const ncInvalidErr = await capture(() => nc.schedule('bad', 'not-a-cron', async () => {}))
let ncCalls = 0
const ncHandler = async () => {
  ncCalls += 1
  if (ncCalls === 2) throw new Error('manual fail')
}
const ncId = await nc.schedule('lifecycle', '0 0 1 1 *', ncHandler, { runOnInit: true, maxRuns: 3 })
const ncSnap = async () => {
  const [j] = await nc.list()
  return {
    name: j.name,
    cron: j.cron,
    status: j.status,
    runCount: j.runCount,
    hasLast: Boolean(j.lastRun),
    hasNext: Boolean(j.nextRun),
  }
}
const ncSnaps = [await ncSnap()]
await nc.pause(ncId)
const ncManualFail = await capture(() => nc.runNow(ncId))
ncSnaps.push(await ncSnap())
await nc.resume(ncId)
ncSnaps.push(await ncSnap())
await nc.runNow(ncId)
ncSnaps.push(await ncSnap())
const ncLimitErr = await capture(() => nc.runNow(ncId))
const ncMissingErr = await capture(() => nc.cancel('missing-id'))
await nc.cancel(ncId)
const ncAfterCancel = await nc.list()
await nc.close()

const nodeCronOut = {
  ncInvalidErr,
  ncSnaps,
  ncCalls,
  ncManualFail,
  ncLimitErr: ncLimitErr.error?.replace(ncId, '<id>'),
  ncMissingErr,
  ncAfterCancel,
}

// --- 5. cron-bullmq ---
const bqBadUrl = await capture(() =>
  bullmqMod.createProvider({ connection: { url: 'http://not-redis' } }),
)
const bq = bullmqMod.createProvider({
  connection: { url: 'rediss://alice:s%40cret@redis.test:6380/2' },
  queueName: 'test-cron',
  timezone: 'UTC',
})
let bqCalls = 0
const bqId = await bq.schedule(
  'nightly',
  '0 3 * * *',
  async () => {
    bqCalls += 1
  },
  {
    maxRuns: 5,
    startDate: '2026-01-01T00:00:00.000Z',
    endDate: '2027-01-01T00:00:00.000Z',
    runOnInit: true,
    noOverlap: true,
  },
)
const bqListActive = await bq.list()
await bq.pause(bqId)
const bqPauseVal = mockState.kv.get('test-cron:cron-paused:nightly')
const bqListPaused = await bq.list()
const worker = mockState.workers[0]
await worker.processor({ name: 'nightly' })
const bqCallsWhilePaused = bqCalls
await bq.resume(bqId)
await worker.processor({ name: 'nightly' })
await bq.runNow(bqId)
await bq.schedule('failing', '0 4 * * *', async () => {
  throw new Error('private db message')
})
const bqWorkerFail = await capture(() => worker.processor({ name: 'failing' }))
const bqCancelMissing = await capture(() => bq.cancel('ghost'))
await bq.cancel(bqId)
await bq.cancel('failing')
await bq.close()

const bullmqOut = {
  bqBadUrl,
  connection: mockState.queues[0].opts.connection,
  upserts: mockState.upserts,
  bqId,
  bqListActive: bqListActive.map(({ lastRun, ...rest }) => ({
    ...rest,
    hasLastRun: Boolean(lastRun),
  })),
  bqPauseVal,
  bqListPaused: bqListPaused.map(({ lastRun, ...rest }) => ({
    ...rest,
    hasLastRun: Boolean(lastRun),
  })),
  bqCallsWhilePaused,
  bqCalls,
  bqWorkerFail,
  bqCancelMissing,
}

console.log(
  JSON.stringify({
    cloudflare: cloudflareOut,
    default: defaultOut,
    postgresql: postgresOut,
    nodeCron: nodeCronOut,
    bullmq: bullmqOut,
  }),
)
