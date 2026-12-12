import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { strict as assert } from 'node:assert'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import * as pkg from '@molecule/api-streak'
const db = new DatabaseSync(':memory:')
const ddl = await readFile(
  new URL('./node_modules/@molecule/api-streak/src/__setup__/streaks.sql', import.meta.url),
  'utf8',
)
db.exec(
  ddl
    .replaceAll('DEFAULT gen_random_uuid()', '')
    .replaceAll('DEFAULT now()', `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
)
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    args = args.map((v) => (v instanceof Date ? v.toISOString() : v))
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
    const rows = stmt.all(...args)
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
const cases = []
const epoch = new Date('2024-02-29T01:00:00.001Z')
const user = randomUUID()
for (const reset_after_hours of [undefined, 0.5, 1, 6, 24, 48])
  for (const freezes_per_period of [undefined, 0, 1, 3]) {
    const config = { activity_kind: 'read', reset_after_hours, freezes_per_period }
    const window = (reset_after_hours ?? 24) * 3600000
    for (const previous of [
      null,
      await pkg.getStreak(user, 'read'),
      ...[0, 1, 3].map((freezes_used) => ({
        ...pkg.initialState(user, 'read', epoch),
        freezes_used,
        current_streak: 3,
        longest_streak: 4,
      })),
    ]) {
      for (const delta of [
        -1,
        0,
        1,
        window - 1,
        window,
        window + 1,
        2 * window - 1,
        2 * window,
        2 * window + 1,
        3 * window,
      ]) {
        const when = new Date(+epoch + delta)
        const result = pkg.computeStreakUpdate({ previous, config, when })
        cases.push({
          config,
          previous,
          when,
          result,
          stale: pkg.isStale(result.state, config, new Date(+when + delta)),
          check: new Date(+when + delta),
          freeze: pkg.consumeFreezeUpdate(result.state, config),
        })
      }
    }
  }
const config = { activity_kind: 'study', reset_after_hours: 1, freezes_per_period: 2 }
const persisted = []
for (const hour of [0, 1, 1, 2, 7, 9, 10, 9, 11, 12, 15]) {
  const when = new Date(+epoch + hour * 3600000)
  const state = await pkg.recordActivity(user, config, when)
  const freeze = await pkg.consumeFreeze(user, config)
  const read = await pkg.getStreak(user, 'study')
  const audit = await pkg.auditStreak(
    user,
    config,
    new Date(+when + (hour === 12 ? 3 : 1) * 3600000),
  )
  persisted.push({ when, state, freeze, read, audit, after: await pkg.getStreak(user, 'study') })
}
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers['x-viewer']) res.locals.session = { userId: req.headers['x-viewer'] }
  next()
})
for (const r of pkg.routes) app[r.method]('/api' + r.path, pkg.requestHandlerMap[r.handler])
pkg.setStreakConfigResolver(() => ({ freezes_per_period: 2 }))
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const java = 'http://127.0.0.1:' + process.argv[2] + '/api'
  const ref = 'http://127.0.0.1:' + server.address().port + '/api'
  const signup = await fetch(java + '/users', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: randomUUID() + '@example.invalid', password: randomUUID() }),
  })
  assert.equal(signup.status, 201)
  const session = await signup.json()
  let total = 0
  for (const loggedIn of [false, true])
    for (const op of ['read', 'freeze', 'record', 'record', 'freeze', 'freeze', 'freeze', 'read']) {
      const actual = []
      for (const [i, url] of [ref, java].entries()) {
        const headers = { 'content-type': 'application/json' }
        if (loggedIn) {
          if (i) headers.authorization = 'Bearer ' + session.accessToken
          else headers['x-viewer'] = session.user.id
        }
        const start = Date.now()
        const response = await fetch(url + '/streaks/weekly' + (op === 'freeze' ? '/freeze' : ''), {
          method: op === 'read' ? 'GET' : 'POST',
          headers,
          body:
            op === 'read'
              ? undefined
              : JSON.stringify({ reset_after_hours: 0, freezes_per_period: 100, when: epoch }),
        })
        assert.equal(response.status, loggedIn ? 200 : 401)
        const value = await response.json()
        const state = value.state ?? value
        if (state.last_activity_date) {
          const time = Date.parse(state.last_activity_date)
          assert.ok(time <= Date.now() && time >= start - 30000)
          state.last_activity_date = 'recent'
        }
        actual.push(value)
      }
      assert.deepEqual(actual[1], actual[0])
      total++
    }
  console.log(JSON.stringify({ user, config, cases, persisted, total }))
} finally {
  server.close()
  db.close()
}
