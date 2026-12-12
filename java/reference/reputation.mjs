import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { strict as assert } from 'node:assert'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { setPool, setStore } from '@molecule/api-database'
import * as pkg from '@molecule/api-reputation'
const schema = process.argv[2]
assert.match(schema, /^rep_[a-f0-9]{32}$/)
const url = new URL(process.env.DATABASE_URL)
url.searchParams.set('options', '-c search_path=' + schema)
const pool = createPool({ connectionString: url.toString(), ssl: false })
setPool(pool)
setStore(createStore(pool))
const app = express()
for (const route of pkg.routes)
  app[route.method]('/api' + route.path, pkg.requestHandlerMap[route.handler])
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name, schema)
  for (const name of ['reputation_scores', 'reputation_events', 'badges']) {
    const ddl = await readFile(
      new URL(`./node_modules/@molecule/api-reputation/src/__setup__/${name}.sql`, import.meta.url),
      'utf8',
    )
    for (const part of ddl.split(';')) if (part.trim()) await pool.query(part)
  }
  const levels = []
  for (const thresholds of [undefined, [], [0, 1, 1, 16, 63, 100], [3, 100, 10]])
    for (let score = -50; score < 5100; score += 3)
      levels.push({ score, thresholds, value: pkg.computeLevel(score, thresholds) })
  const user = randomUUID()
  const path = 'http://127.0.0.1:' + server.address().port + '/api/users/' + user
  async function read(endpoint) {
    const response = await fetch(path + endpoint)
    assert.equal(response.status, 200)
    return response.json()
  }
  const initial = await read('/reputation')
  const empty = await read('/badges')
  const source = { sourceId: 'item', metadata: { reward: 'helpful', value: 1 } }
  const recorded = await pkg.recordEvent(user, 'helpful', 514, source)
  const score = await read('/reputation')
  const events = await pkg.getEvents(user)
  const badge = await pkg.awardBadge(user, 'first')
  assert.deepEqual(await pkg.awardBadge(user, 'first'), badge)
  await pkg.awardBadge(user, 'writer')
  const badges = await read('/badges')
  assert.deepEqual(
    await pkg.listBadges(user),
    badges.map((b) => ({ ...b, awardedAt: new Date(b.awardedAt) })),
  )
  const revoked = [await pkg.revokeBadge(user, 'writer'), await pkg.revokeBadge(user, 'writer')]
  console.log(
    JSON.stringify({
      levels,
      user,
      initial,
      empty,
      source,
      recorded,
      score,
      events,
      badges,
      revoked,
    }),
  )
} finally {
  server.close()
  await pool.end()
}
