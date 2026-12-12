import { createProvider as local } from '@molecule/api-scheduler-default'
import { createProvider as edge } from '@molecule/api-scheduler-cloudflare'
import {
  createProvider as pg,
  advisoryKeyForTask,
  createPostgresTaskRunLock,
} from '@molecule/api-scheduler-postgresql'
import {
  createProvider as elect,
  createPostgresLockFactory,
} from '@molecule/api-instance-leadership-postgresql'
import { setTimeout as pause } from 'node:timers/promises'
const records = {}
const tasks = [
  { name: 'disabled', enabled: false, handler: () => {} },
  { name: 'sync', handler: () => {} },
  {
    name: 'broken',
    handler: () => {
      throw new Error('unavailable')
    },
  },
].map((t) => ({ ...t, intervalMs: 60000 }))
const normalize = (rows) =>
  rows.map((row) => ({
    ...row,
    lastRunAt: !!row.lastRunAt,
    lastSuccessAt: !!row.lastSuccessAt,
    nextRunAt: !!row.nextRunAt,
    durationMs: row.durationMs !== null,
  }))
for (const [kind, create] of Object.entries({ local, edge })) {
  const s = create({ staggerMs: 0, respectIntervalWithinIsolate: true })
  const steps = []
  if (kind === 'local') {
    for (const invalid of [
      () => create({ staggerMs: -1 }),
      () => s.schedule({ ...tasks[1], intervalMs: 0 }),
    ]) {
      try {
        invalid()
      } catch (e) {
        steps.push(e.message)
      }
    }
  } else steps.push(await s.runDueTasks())
  tasks.forEach((task) => s.schedule(task))
  steps.push(s.getStatus('missing'), normalize(s.getAllStatuses()))
  s.start()
  s.start()
  if (kind === 'edge') {
    steps.push(normalize(await s.runDueTasks()), normalize(await s.runDueTasks()))
  } else await pause(35)
  steps.push(normalize(s.getAllStatuses()))
  s.stop()
  steps.push(normalize(s.getAllStatuses()), s.unschedule('sync'), s.unschedule('sync'))
  s.schedule({ ...tasks[2], enabled: false })
  steps.push(normalize(s.getAllStatuses()))
  records[kind] = steps
}
const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
if (connectionString) {
  if (new URL(connectionString).hostname !== '127.0.0.1')
    throw new Error('Expected disposable database')
  const lockClassId = Number(process.argv[2])
  const opts = { connectionString, lockClassId }
  const left = createPostgresTaskRunLock(opts),
    right = createPostgresTaskRunLock(opts)
  const name = 'nightly-🔥'
  const values = [name, advisoryKeyForTask(name)]
  try {
    await left.runExclusive(name, async () => {
      values.push(
        await right.runExclusive(name, async () => {}),
        await left.runExclusive(name, async () => {}),
      )
    })
    values.push(await right.runExclusive(name, async () => {}))
    await left.runExclusive(name, async () => {}, { holdMs: 60000 })
    values.push(await right.runExclusive(name, async () => {}))
  } finally {
    await left.close()
    await right.close()
  }
  const s = pg({ ...opts, staggerMs: 0 })
  s.schedule(tasks[1])
  s.start()
  for (let n = 0; !s.getStatus('sync').totalRuns && n < 150; n++) await pause(20)
  values.push(normalize(s.getAllStatuses()))
  s.stop()
  records.pg = values
  const lead = () =>
    elect({
      createSession: createPostgresLockFactory({ connectionString, lockId: lockClassId }),
      retryMs: 60,
    })
  const a = lead(),
    b = lead()
  const states = []
  const snap = () => states.push([a.state(), a.isLeader(), b.state(), b.isLeader()])
  const wait = async (s) => {
    for (let i = 0; i < 150 && !s.isLeader(); i++) await pause(20)
  }
  snap()
  try {
    a.acquire({ onAcquired() {} })
    await wait(a)
    b.acquire({ onAcquired() {} })
    await pause(80)
    snap()
    await a.release()
    await wait(b)
    snap()
  } finally {
    await a.release()
    await b.release()
  }
  snap()
  records.leadership = states
}
console.log(JSON.stringify(records))
