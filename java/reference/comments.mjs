import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { once } from 'node:events'
import express from 'express'
import { strict as assert } from 'node:assert'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import { setProvider } from '@molecule/api-rate-limit'
import { provider } from '@molecule/api-rate-limit-memory'
const dir = new URL('./node_modules/@molecule/api-resource-comment/src/', import.meta.url)
const db = new DatabaseSync(':memory:')
db.exec('PRAGMA foreign_keys=ON')
for (const table of ['comments', 'comment_numbers']) {
  const sql = await readFile(new URL(`__setup__/${table}.sql`, dir), 'utf8')
  db.exec(
    sql
      .replaceAll('DEFAULT gen_random_uuid()', '')
      .replaceAll('DEFAULT now()', `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  )
}
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
    const rows = stmt.all(...args)
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
setProvider(provider)
const tmp = new URL(`./.router-${randomUUID()}.mjs`, import.meta.url)
const router = await readFile(new URL('scaffold-router.ts', dir), 'utf8')
await writeFile(tmp, stripTypeScriptTypes(router), { flag: 'wx' })
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers['x-viewer']) res.locals.session = { userId: req.headers['x-viewer'] }
  next()
})
try {
  app.use('/api', (await import(tmp)).default)
} finally {
  await unlink(tmp)
}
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
  async function compare(method, path, viewer, body, expected) {
    const observed = []
    for (const [index, url] of [ref, java].entries()) {
      const headers = { 'content-type': 'application/json' }
      if (viewer != null) {
        if (!index) headers['x-viewer'] = users[viewer].user.id
        else headers.authorization = 'Bearer ' + users[viewer].accessToken
      }
      const replace = (text) => text?.replace(/@(\d+)/g, (_, n) => ids[index][Number(n)])
      const response = await fetch(url + replace(path), {
        method,
        headers,
        body: replace(JSON.stringify(body)),
      })
      const raw = await response.text()
      assert.equal(
        response.status,
        expected,
        method + ' ' + path + ' ' + index + ' ' + raw.slice(0, 100),
      )
      const data = raw ? JSON.parse(raw) : null
      if (expected === 201) {
        assert.match(data.id, /^[a-f0-9-]{36}$/)
        ids[index].push(data.id)
      }
      const normalized = JSON.parse(
        JSON.stringify(data, (key, value) => {
          if (value && ['createdAt', 'updatedAt', 'editedAt'].includes(key)) {
            assert.equal(new Date(value).toISOString(), value)
            return 'instant'
          }
          if (value && (key === 'id' || key === 'parentId')) {
            assert.ok(ids[index].includes(value))
            return ids[index].indexOf(value)
          }
          return value
        }),
      )
      observed.push([
        normalized,
        response.headers.get('ratelimit-limit'),
        response.headers.get('ratelimit-remaining'),
      ])
    }
    assert.deepEqual(observed[1], observed[0], method + ' ' + path)
    total++
  }
  const root = '/project/shared/comments'
  await compare('POST', root, null, { body: 'hello' }, 401)
  await compare('POST', '/4invalid/x/comments', 0, { body: 'test' }, 400)
  for (const bad of [
    {},
    { body: null },
    { body: false },
    { body: [] },
    { body: ' ' },
    { body: 'x'.repeat(10001) },
    { body: 'x', parentId: 'bad' },
    { body: 'x', authorName: '' },
    { body: 'x', authorName: 'x'.repeat(121) },
    { body: '', authorName: 1, parentId: null },
  ])
    await compare('POST', root, 0, bad, 400)
  await compare('POST', root, 0, { body: ' first ', authorName: 'ignored' }, 201)
  await compare('POST', root, 1, { body: 'second' }, 201)
  await compare('POST', root, 1, { body: 'reply', parentId: '@0' }, 201)
  for (const path of [
    root,
    root + '?order=asc&limit=1&offset=1',
    root + '?limit=999&offset=-1',
    root + '/count',
    '/comments/@0',
    '/comments/@0/replies',
    '/comments/@2/replies',
  ])
    await compare('GET', path, null, undefined, 200)
  await compare('PUT', '/comments/@0', 1, { body: 'wrong' }, 403)
  await compare('PUT', '/comments/@0', 0, { body: ' ' }, 400)
  await compare('PUT', '/comments/@0', 0, { body: ' edited ' }, 200)
  await compare('GET', '/comments/@0', 0, undefined, 200)
  await compare('DELETE', '/comments/@0', 1, undefined, 404)
  await compare('DELETE', '/comments/@0', 0, undefined, 204)
  await compare('GET', '/comments/@2', null, undefined, 404)
  await compare('GET', root + '/count', null, undefined, 200)
  await compare('DELETE', '/comments/@1', 1, undefined, 204)
  await compare('GET', root, null, undefined, 200)
  console.log(total)
} finally {
  server.close()
  db.close()
}
