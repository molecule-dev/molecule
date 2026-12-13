import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore } from '@molecule/api-database'
import * as p from '@molecule/api-streak'
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE streaks(id TEXT PRIMARY KEY,user_id TEXT,activity_kind TEXT,current_streak INTEGER,longest_streak INTEGER,last_activity_date TEXT,freezes_used INTEGER,createdAt TEXT,updatedAt TEXT, UNIQUE(user_id,activity_kind))',
)
setStore(
  createStore({
    async query(sql, values = []) {
      const stmt = db.prepare(sql)
      const args = values.map((v) => (v instanceof Date ? v.toISOString() : v))
      if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
      const rows = stmt.all(...args)
      return { rows, rowCount: rows.length }
    },
  }),
)
const uid = process.argv[2]
const start = new Date('2026-03-08T01:00:00Z')
const engine = []
for (const hours of [1, 6, 24, 48]) {
  for (const cap of [0, 1, 2]) {
    const config = { activity_kind: 'unit', reset_after_hours: hours, freezes_per_period: cap }
    const previous = {
      ...p.initialState(uid, 'unit', start),
      current_streak: 3,
      longest_streak: 5,
      freezes_used: 1,
    }
    const window = hours * 3600000
    for (const delta of [-1, 0, window - 1, window, window * 2 - 1, window * 2, window * 5]) {
      const when = new Date(+start + delta)
      const input = { previous, config, when }
      engine.push({
        ...input,
        update: p.computeStreakUpdate(input),
        consume: p.consumeFreezeUpdate(previous, config),
        stale: p.isStale(previous, config, when),
      })
    }
  }
}
const service = []
const config = { activity_kind: 'daily', freezes_per_period: 1 }
for (const [op, hour] of [
  ['getStreak'],
  ['consumeFreeze'],
  ['auditStreak', 1],
  ['recordActivity', 0],
  ['recordActivity', 24],
  ['recordActivity', 72],
  ['recordActivity', 12],
  ['consumeFreeze'],
  ['recordActivity', 120],
  ['consumeFreeze'],
  ['auditStreak', 169],
  ['getStreak'],
]) {
  const when = hour == null ? null : new Date(+start + hour * 3600000)
  const value = await p[op](uid, op === 'getStreak' ? 'daily' : config, when)
  service.push({ op, when, value })
}
const routes = []
for (const userId of [null, uid]) {
  for (const handler of [
    'read',
    'freeze',
    'record',
    'record',
    'freeze',
    'read',
    'freeze',
    'read',
  ]) {
    const route = p.routes.find((r) => r.handler === handler)
    const item = { method: route.method, path: route.path.replace(':activityKind', 'walk'), userId }
    const res = {
      locals: { session: { userId } },
      status(n) {
        item.status = n
        return this
      },
      json(body) {
        item.body = body
      },
    }
    p.setStreakConfigResolver(() => ({ freezes_per_period: 1, activity_kind: 'ignored' }))
    await p[handler](
      {
        params: { activityKind: 'walk' },
        body: { userId: 'other', current_streak: 999, freezes_per_period: 100 },
      },
      res,
    )
    routes.push(item)
  }
}
console.log(JSON.stringify({ engine, service, config, routes }))
