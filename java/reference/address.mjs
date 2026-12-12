import { mountJournal, compareJournal } from './journal.mjs'
import { mountTasks, compareTasks } from './task.mjs'
import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { strict as assert } from 'node:assert'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { coerceSqliteParam, normalizeSqliteRows } from '@molecule/api-database-sqlite/utilities.js'
import { setPool, setStore } from '@molecule/api-database'
import * as pkg from '@molecule/api-resource-address'
const db = new DatabaseSync(':memory:')
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers['x-viewer']) res.locals.session = { userId: req.headers['x-viewer'] }
  next()
})
const sql = await readFile(
  new URL(
    './node_modules/@molecule/api-resource-address/src/__setup__/addresses.sql',
    import.meta.url,
  ),
  'utf8',
)
db.exec(
  sql
    .replaceAll('DEFAULT gen_random_uuid()', '')
    .replaceAll('DEFAULT now()', `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
)
for (const route of pkg.routes)
  app[route.method]('/api' + route.path, pkg.requestHandlerMap[route.handler])
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    const values = args.map(coerceSqliteParam)
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...values).changes }
    const rows = stmt.all(...values)
    normalizeSqliteRows(rows, stmt.columns())
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
await mountTasks(app, db)
await mountJournal(app, db)
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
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
  const ids = [[], []]
  let total = 0
  async function compare(method, path, viewer, status, body) {
    const outputs = []
    for (const [i, url] of [ref, java].entries()) {
      const headers = { 'content-type': 'application/json' }
      if (viewer != null) {
        if (i) headers.authorization = 'Bearer ' + users[viewer].accessToken
        else headers['x-viewer'] = users[viewer].user.id
      }
      const res = await fetch(url + '/addresses' + path.replace(/@(\d)/, (_, n) => ids[i][n].id), {
        method,
        headers,
        body: JSON.stringify(body),
      })
      assert.equal(res.status, status, method + ' ' + path + ' ' + i)
      if (status === 204) assert.equal(await res.text(), '')
      else {
        const output = await res.json()
        for (const row of output.data ?? [output]) {
          if (!row.id) continue
          assert.match(row.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
          assert.equal(row.userId, users[viewer].user.id)
          assert.equal(new Date(row.createdAt).toISOString(), row.createdAt)
          assert.equal(row.updatedAt, row.createdAt)
          if (status === 201) ids[i].push({ id: row.id, createdAt: row.createdAt })
          const index = ids[i].findIndex((x) => x.id === row.id)
          assert.ok(index >= 0)
          assert.equal(ids[i][index].createdAt, row.createdAt)
          row.id = index
          row.createdAt = row.updatedAt = 'timestamp'
        }
        outputs.push(output)
      }
    }
    assert.deepEqual(outputs[1], outputs[0], method + ' ' + path)
    total++
  }
  const valid = {
    recipientName: 'Ada',
    line1: '3 Road',
    city: 'Seattle',
    postalCode: '98101',
    countryIso: 'us',
  }
  for (const [method, path] of [
    ['GET', ''],
    ['POST', ''],
    ['PATCH', '/x'],
    ['DELETE', '/x'],
    ['GET', '/x'],
    ['POST', '/x/default'],
  ])
    await compare(method, path, null, 401)
  for (const body of [
    {},
    { countryIso: 'u' },
    { countryIso: 'USA' },
    { countryIso: '9?' },
    { countryIso: null },
    { line2: null },
    { phone: 'a'.repeat(65) },
    { label: '' },
    { isDefaultShipping: 1 },
    { city: 55 },
    { postalCode: '' },
    { isDefaultBilling: 'true' },
    { line1: 'z'.repeat(256) },
  ])
    await compare('POST', '', 0, 400, Object.keys(body).length ? { ...valid, ...body } : body)
  for (const [viewer, label] of [
    [0, 'home'],
    [1, 'other'],
    [0, 'business'],
    [0, 'new'],
  ])
    await compare('POST', '', viewer, 201, {
      ...valid,
      label,
      isDefaultShipping: true,
      isDefaultBilling: label !== 'business',
      userId: users[1].user.id,
    })
  for (const i of [0, 1]) await compare('GET', '', i, 200)
  for (const [method, path, body] of [
    ['GET', '/@0'],
    ['PATCH', '/@0', { city: 'Rome' }],
    ['DELETE', '/@0'],
    ['POST', '/@0/default', { kind: 'shipping' }],
  ])
    await compare(method, path, 1, 404, body)
  for (const kind of ['unknown', false, null])
    await compare('POST', '/@0/default', 0, 400, { kind })
  for (const kind of ['billing', 'shipping']) {
    await compare('POST', '/@0/default', 0, 204, { kind })
    await compare('GET', '', 0, 200)
  }
  await compare('PATCH', '/@2', 0, 400, { label: null })
  await compare('PATCH', '/@2', 0, 200, {
    countryIso: 'gb',
    city: 'London',
    isDefaultShipping: true,
    userId: users[1].user.id,
  })
  await compare('GET', '/@2', 0, 200)
  await compare('GET', '', 0, 200)
  await compare('DELETE', '/@2', 0, 204)
  await compare('DELETE', '/@2', 0, 404)
  await compare('GET', '', 0, 200)
  process.stdout.write(
    JSON.stringify({
      total,
      journal: await compareJournal(ref, java, users),
      tasks: await compareTasks(ref, java, users),
      user: users[0].user.id,
    }),
  )
} finally {
  server.close()
  db.close()
}
