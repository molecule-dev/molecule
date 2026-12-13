import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import * as board from '@molecule/api-leaderboard'
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE leaderboard_events (id TEXT PRIMARY KEY,metric TEXT,user_id TEXT,value REAL,scope_key TEXT,occurred_at TEXT); CREATE TABLE leaderboard_rollups (id TEXT PRIMARY KEY,metric TEXT,window_kind TEXT,window_start TEXT,window_end TEXT,scope_key TEXT,user_id TEXT,score REAL,rank INTEGER)',
)
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    args = args.map((item) => (item instanceof Date ? item.toISOString() : item))
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
    const rows = stmt.all(...args)
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
const now = new Date('2024-02-29T04:05:06.789Z')
const events = []
for (let i = 0; i < 180; i++) {
  const user_id = ['zoe', 'bob', 'Åsa', 'alice', '٣', '🦋', 'A'][i % 7]
  const when = new Date(
    +now + [0, 30, 1, -1, 100000000, -3 * 86400000, -8 * 86400000, -30 * 86400000, 86400000][i % 9],
  )
  const value = (((i * 3) % 11) - 6) * 0.25
  const scopeKey = i % 3 ? 'group' : undefined
  events.push({ user_id, when, value, scopeKey })
  await board.recordMetric(user_id, 'points', value, when, scopeKey)
}
const cases = []
const windows = [
  'daily',
  'weekly',
  'monthly',
  'all-time',
  { start: new Date(+now - 1), end: new Date(+now + 30) },
]
for (const window of windows)
  for (const scopeKey of [undefined, 'group', 'missing'])
    for (const tieBreak of ['none', 'earliest', 'user_id'])
      for (const aggregation of ['sum', 'count', 'max', 'latest'])
        for (const page of [
          {},
          { limit: 2, offset: 1 },
          { limit: 0, offset: -1 },
          { limit: 1, offset: 7 },
        ]) {
          const options = { metric: 'points', window, scopeKey, now, tieBreak, ...page }
          const rows = board.computeLeaderboard({ events, options, aggregation })
          cases.push({ options, aggregation, rows, resolved: board.resolveWindow(window, now) })
        }
const storage = []
for (const window of windows)
  for (const scopeKey of [undefined, 'group']) {
    const options = {
      metric: 'points',
      window,
      scopeKey,
      now,
      tieBreak: 'user_id',
      limit: 2,
      offset: 1,
    }
    const selected = await board.getLeaderboard(options)
    const ranked = await board.rollupLeaderboard(options)
    await board.rollupLeaderboard(options)
    storage.push({ options, selected, ranked })
  }
const rollups = db
  .prepare(
    'select metric,window_kind,window_start,window_end,scope_key,user_id,score,rank from leaderboard_rollups order by window_kind,scope_key,user_id',
  )
  .all()
await board.deleteEvents('points', 'group')
const remaining = db.prepare('select count(*) as n from leaderboard_events').get().n
await board.deleteEvents('points')
const after = db.prepare('select count(*) as n from leaderboard_events').get().n
db.close()
console.log(JSON.stringify({ events, cases, storage, rollups, remaining, after }))
