import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { strict as assert } from 'node:assert'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import * as follows from '@molecule/api-resource-follow'
import * as bookmarks from '@molecule/api-resource-bookmark'
import * as reactions from '@molecule/api-resource-reaction'
const db = new DatabaseSync(':memory:')
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers['x-viewer']) res.locals.session = { userId: req.headers['x-viewer'] }
  next()
})
for (const [kind, pkg] of [
  ['bookmark', bookmarks],
  ['follow', follows],
  ['reaction', reactions],
]) {
  const sql = await readFile(
    new URL(
      `./node_modules/@molecule/api-resource-${kind}/src/__setup__/${kind}s.sql`,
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
reactions.registerReactionResourceAccessPolicy('post', (ctx) => ctx.resourceId !== 'private')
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
  const identities = [new Map(), new Map()]
  function normalize(row, i) {
    if (!row.id) return
    assert.match(row.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
    assert.equal(row.createdAt, row.updatedAt)
    assert.equal(new Date(row.createdAt).toISOString(), row.createdAt)
    const identity = [
      row.resourceType,
      row.resourceId,
      row.userId,
      row.type,
      row.targetId,
      row.targetType,
      row.followerId,
    ].join('|')
    const keys = [row.id, row.createdAt]
    if (identities[i].has(identity)) assert.deepEqual(keys, identities[i].get(identity))
    else identities[i].set(identity, keys)
    row.id = identity
    row.createdAt = row.updatedAt = 'timestamp'
  }
  let total = 0
  async function compare(method, path, viewer, status, body) {
    const outputs = []
    for (const [i, url] of [ref, java].entries()) {
      const headers = { 'content-type': 'application/json' }
      if (viewer != null) {
        if (i) headers.authorization = 'Bearer ' + users[viewer].accessToken
        else headers['x-viewer'] = users[viewer].user.id
      }
      const res = await fetch(url + path, { method, headers, body: JSON.stringify(body) })
      assert.equal(res.status, status, method + ' ' + path + ' ' + i)
      if (status === 204) assert.equal(await res.text(), '')
      else {
        assert.match(res.headers.get('content-type'), /^application\/json/)
        const value = await res.json()
        normalize(value, i)
        for (const row of value.data ?? []) normalize(row, i)
        outputs.push(value)
      }
    }
    assert.deepEqual(outputs[1], outputs[0], method + ' ' + path)
    total++
  }
  const list = '/bookmarks',
    reactionsPath = '/post/42/reactions'
  for (const [method, path] of [
    ['GET', list],
    ['POST', list],
    ['GET', list + '/folders'],
    ['GET', list + '/check/post/42'],
    ['DELETE', list + '/post/42'],
    ['POST', reactionsPath],
    ['DELETE', reactionsPath],
  ])
    await compare(method, path, null, 401, method === 'POST' ? {} : undefined)
  for (const value of [null, 1, false, '', 'a'.repeat(256), [], {}, ['foo']]) {
    await compare('POST', list, 0, 400, { resourceType: value, resourceId: value, folder: value })
    await compare('POST', reactionsPath, 0, 400, { type: value })
  }
  for (const [resourceType, resourceId, folder] of [
    ['post', '42', 'Reading'],
    ['post', '42', 'Other'],
    ['post', '43', 'Reading'],
    ['post', '44'],
    ['wiki', '9', 'News'],
    ['wiki', '10', 'Å'],
  ])
    await compare('POST', list, 0, 201, { resourceType, resourceId, folder, ignored: true })
  for (const user of [0, 1])
    for (const path of [
      '',
      '/folders',
      '/check/post/42',
      '?limit=1&offset=2',
      '?limit=-1',
      '?limit=0',
      '?limit=99999',
      '?limit=2abc&offset=1',
      '?resourceType=wiki',
      '?folder=Reading',
      '?resourceType=post&folder=News',
    ])
      await compare('GET', list + path, user, 200)
  for (const user of [1, 0, 0]) {
    await compare('DELETE', list + '/post/42', user, 204)
    await compare('GET', list + '/check/post/42', 0, 200)
  }
  for (const path of ['/post/private/reactions', '/other/42/reactions']) {
    await compare('GET', path, null, 404)
    await compare('POST', path, 0, 404, { type: 'like' })
    await compare('DELETE', path, 0, 404)
  }
  for (const [user, type] of [
    [0, 'like'],
    [0, 'like'],
    [1, 'like'],
    [0, '❤'],
    [1, 'star'],
  ])
    await compare('POST', reactionsPath, user, 201, { type, ignored: 'ok' })
  for (const user of [null, 0, 1]) await compare('GET', reactionsPath, user, 200)
  for (const query of ['?type=like', '?type=none', '']) {
    await compare('DELETE', reactionsPath + query, 0, 204)
    await compare('GET', reactionsPath, 0, 200)
  }
  for (const [method, path] of [
    ['GET', '/following'],
    ['GET', '/follow/check/post/42'],
    ['POST', '/follow/post/42'],
    ['DELETE', '/follow/post/42'],
  ])
    await compare(method, path, null, 401)
  for (const [user, target] of [
    [0, 'post/42'],
    [1, 'post/42'],
    [0, 'post/42'],
    [0, 'post/43'],
    [1, 'project/21'],
  ])
    await compare('POST', '/follow/' + target, user, 201)
  for (const query of [
    '',
    '?limit=1',
    '?limit=99999',
    '?limit=-1',
    '?limit=2abc&offset=1',
    '?limit=0',
  ]) {
    await compare('GET', '/post/42/followers' + query, null, 200)
    for (const user of [0, 1]) await compare('GET', '/following' + query, user, 200)
  }
  for (const user of [0, 1]) await compare('GET', '/follow/check/post/43', user, 200)
  for (const user of [0, 0]) {
    await compare('DELETE', '/follow/post/42', user, 204)
    await compare('GET', '/follow/check/post/42', user, 200)
    await compare('GET', '/post/42/followers', null, 200)
  }
  console.log(total)
} finally {
  server.close()
  db.close()
}
