import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore } from '@molecule/api-database'
import * as p from '@molecule/api-leaderboard'
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE leaderboard_events(id TEXT PRIMARY KEY,metric TEXT,user_id TEXT,scope_key TEXT,value REAL,occurred_at TEXT); CREATE TABLE leaderboard_rollups(id TEXT PRIMARY KEY,metric TEXT,window_kind TEXT,window_start TEXT,window_end TEXT,scope_key TEXT,user_id TEXT,score REAL,rank INTEGER)',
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
const now = new Date('2024-02-29T11:00:00Z')
const date = (h) => new Date(+now + h * 3600000)
const events = [
  ['c', 3, -2],
  ['a', 2, -3],
  ['a', 1, 0],
  ['d', 1, 0],
  ['d', -1, 0],
  ['b', 3, -10],
  ['a', 5, -20],
  ['a', 6, -120],
  ['b', 3, -500],
  ['b', 4, -2000],
  ['a', 99, 13],
  ['a', 30, 0, 'team'],
  ['f', 3, -1, 'team'],
].map(([user_id, value, h, scopeKey]) => ({ user_id, value, when: date(h), scopeKey }))
const metric = process.argv[2]
for (const e of events) await p.recordMetric(e.user_id, metric, e.value, e.when, e.scopeKey)
const rows = []
for (const window of ['daily', 'weekly', 'monthly', 'all-time', { start: date(-10), end: now }]) {
  for (const aggregation of ['sum', 'latest', 'count', 'max']) {
    for (const tieBreak of ['none', 'earliest', 'user_id']) {
      for (const selection of [{}, { scopeKey: 'team' }, { limit: 2, offset: 1 }]) {
        const options = { metric, window, now, tieBreak, ...selection }
        const board = p.computeLeaderboard({ events, options, aggregation })
        rows.push({ options, aggregation, board, resolved: p.resolveWindow(window, now) })
      }
    }
  }
}
const service = []
for (const i of [0, 2, 7, 9, 15, 32, 40, 74, 108, 109, 144]) {
  const { options, aggregation } = rows[i]
  const result = await p.getLeaderboard(options, aggregation)
  const rollup = await p.rollupLeaderboard(options, aggregation)
  service.push({ i, result, rollup })
}
const stored = db
  .prepare(
    'select metric,window_kind,window_start,window_end,scope_key,user_id,score,rank from leaderboard_rollups',
  )
  .all()
await p.deleteEvents(metric, 'team')
const deleted = await p.getLeaderboard(rows[1].options)
const errors = []
for (const options of [
  { window: 'missing' },
  { window: 'weekly', limit: -1 },
  { window: 'daily', limit: 1.5 },
  { window: { start: now, end: now } },
]) {
  try {
    p.computeLeaderboard({ options, events })
  } catch (e) {
    errors.push({ options, message: e.message })
  }
}
console.log(JSON.stringify({ events, rows, service, stored, deleted, errors }))
