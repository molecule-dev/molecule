import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { strict as assert } from 'node:assert'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { setPool, setStore } from '@molecule/api-database'
import * as pkg from '@molecule/api-notifications-preferences'

const schema = process.argv[3]
assert.match(schema, /^prefs_[a-f0-9]{32}$/)
const url = new URL(process.env.DATABASE_URL)
url.searchParams.set('options', '-c search_path=' + schema)
const pool = createPool({ connectionString: url.toString(), ssl: false })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers['x-viewer']) res.locals.session = { userId: req.headers['x-viewer'] }
  next()
})
for (const route of pkg.routes)
  app[route.method]('/api' + route.path, pkg.requestHandlerMap[route.handler])
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name, schema)
  const ddl = await readFile(
    new URL(
      './node_modules/@molecule/api-notifications-preferences/src/__setup__/notifications_preferences.sql',
      import.meta.url,
    ),
    'utf8',
  )
  for (const part of ddl.split(';')) if (part.trim()) await pool.query(part)
  const java = 'http://127.0.0.1:' + process.argv[2] + '/api'
  const ref = 'http://127.0.0.1:' + server.address().port + '/api'
  const users = []
  for (let i = 0; i < 2; i++) {
    const response = await fetch(java + '/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: randomUUID() + '@example.invalid', password: randomUUID() }),
    })
    assert.equal(response.status, 201)
    users.push(await response.json())
  }
  let total = 0
  async function compare(method, viewer, status, body) {
    const outputs = []
    for (const [i, url] of [ref, java].entries()) {
      const headers = { 'content-type': 'application/json' }
      if (viewer != null) {
        if (i) headers.authorization = 'Bearer ' + users[viewer].accessToken
        else headers['x-viewer'] = users[viewer].user.id
      }
      const res = await fetch(url + '/me/notification-preferences?userId=' + users[1].user.id, {
        method,
        headers,
        body: JSON.stringify(body),
      })
      assert.equal(res.status, status, method + ' ' + total + ' ' + i)
      assert.match(res.headers.get('content-type'), /^application\/json/)
      outputs.push(await res.json())
    }
    assert.deepEqual(outputs[1], outputs[0])
    total++
  }
  await compare('GET', null, 401)
  await compare('PUT', null, 401, {})
  await compare('GET', 0, 200)
  for (const patch of [
    [],
    { '': {} },
    { news: null },
    { news: [] },
    { news: { send: true } },
    { news: { push: 1 } },
    { news: { sms: 'yes' } },
    { news: { inApp: null } },
    { news: { email: false }, invalid: 3 },
    { userId: users[1].user.id },
  ])
    await compare('PUT', 0, 400, patch)
  for (const patch of [
    {},
    { news: {} },
    { news: { email: false } },
    { news: { sms: false }, alerts: { inApp: false } },
    { 新着: { push: false } },
    { news: { email: true, push: false } },
  ]) {
    await compare('PUT', 0, 200, patch)
    await compare('GET', 0, 200)
    await compare('GET', 1, 200)
  }
  const checks = []
  for (const user of users)
    for (const type of ['news', 'alerts', '新着', 'other'])
      for (const channel of ['email', 'push', 'sms', 'inApp'])
        checks.push({
          id: user.user.id,
          type,
          channel,
          value: await pkg.isEnabled(user.user.id, type, channel),
        })
  console.log(JSON.stringify({ total, checks }))
} finally {
  server.close()
  await pool.end()
}
