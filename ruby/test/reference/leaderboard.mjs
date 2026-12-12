import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as api from '@molecule/api-leaderboard'
const ddl = [
  'CREATE TABLE leaderboard_events (id TEXT PRIMARY KEY,metric TEXT,user_id TEXT,value REAL,scope_key TEXT,occurred_at TEXT)',
  'CREATE TABLE leaderboard_rollups (id TEXT PRIMARY KEY,metric TEXT,user_id TEXT,score REAL,rank INTEGER,scope_key TEXT,window_kind TEXT,window_start TEXT,window_end TEXT)',
]
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
for (const statement of ddl) await db.query(statement)
const now = new Date('2024-03-03T22:44:55Z')
const events = [
  ['c', 3, 2],
  ['a', 1, 1],
  ['c', -1, 2],
  ['b', 2, 1],
  ['d', 1, 0],
  ['b', 8, -5],
  ['a', 7, -4],
  ['e', 9, -10],
  ['a', 5, 0, 'team'],
  ['e', 1, 24],
  ['f', 4, -2000],
].map(([user_id, value, hour, scopeKey]) => ({
  user_id,
  value,
  when: new Date(Date.UTC(2024, 2, 3, hour)),
  scopeKey,
}))
const metric = 'score'
for (const item of events)
  await api.recordMetric(item.user_id, metric, item.value, item.when, item.scopeKey)
await api.recordMetric('z', 'other', 77, now)
const boards = []
for (const window of [
  'daily',
  'weekly',
  'monthly',
  'all-time',
  { start: new Date('2024-03-03'), end: new Date('2024-03-03T02:00:00Z') },
]) {
  for (const aggregation of ['sum', 'latest', 'count', 'max']) {
    for (const tieBreak of ['none', 'earliest', 'user_id']) {
      for (const more of [
        {},
        { scopeKey: 'team' },
        { limit: 2, offset: 1 },
        { limit: 0, offset: -2 },
      ]) {
        const options = { metric, window, now, tieBreak, ...more }
        const rows = api.computeLeaderboard({ events, options, aggregation })
        boards.push({ options, aggregation, rows, period: api.resolveWindow(window, now) })
      }
    }
  }
}
const ops = []
async function op(name, ...args) {
  try {
    ops.push([name, args, (await api[name](...args)) ?? null])
  } catch (e) {
    ops.push([name, args, { error: e.message }])
  }
}
const opts = { metric, window: 'daily', now, limit: 1, offset: 1 }
await op('getLeaderboard', opts)
await op('getLeaderboard', { ...opts, limit: -1 })
await op('getLeaderboard', { ...opts, limit: 1.5 })
await op('getLeaderboard', { ...opts, window: 'unknown' })
await op('getLeaderboard', { ...opts, window: { start: now, end: now } })
await op('rollupLeaderboard', opts)
await op('rollupLeaderboard', opts, 'max')
await op('rollupLeaderboard', { ...opts, scopeKey: 'team' })
await op('deleteEvents', metric, 'team')
await op('getLeaderboard', { ...opts, scopeKey: 'team', offset: 0 })
await op('getLeaderboard', opts)
await op('deleteEvents', metric)
await op('getLeaderboard', opts)
await op('getLeaderboard', { ...opts, metric: 'other', offset: 0 })
const query =
  'SELECT metric,user_id,score,rank,scope_key,window_kind,window_start,window_end FROM leaderboard_rollups ORDER BY scope_key,user_id'
const saved = (await db.query(query)).rows
console.log(JSON.stringify({ ddl, events, metric, now, boards, ops, query, saved }))
await pool.end()
