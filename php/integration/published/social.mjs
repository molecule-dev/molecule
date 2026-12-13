import * as bookmark from '@molecule/api-resource-bookmark'
import * as follow from '@molecule/api-resource-follow'
import * as reaction from '@molecule/api-resource-reaction'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
const out = { bookmark: [], follow: [], reaction: [] }
const a = '11111111-1234-4234-8234-111111111111',
  b = '22222222-1234-4234-8234-222222222222'
for (const [table, cols] of Object.entries({
  bookmarks: 'userId TEXT, resourceType TEXT, resourceId TEXT, folder TEXT',
  follows: 'followerId TEXT, targetType TEXT, targetId TEXT',
  reactions: 'resourceType TEXT, resourceId TEXT, userId TEXT, type TEXT',
}))
  await pool.query(
    'CREATE TABLE ' +
      table +
      '(id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),' +
      cols +
      ',createdAt TEXT DEFAULT CURRENT_TIMESTAMP)',
  )
const resource = { resourceType: 'article', resourceId: 'demo' },
  target = { targetType: 'post', targetId: 'demo' }
const handler =
  (kind, api) =>
  async (name, method, path, params = {}, body = {}, who = a, query = {}, policy = false) => {
    const item = {
      method,
      path,
      body,
      who,
      query,
      policy,
      status: 200,
      response: null,
    }
    const res = {
      locals: { session: who ? { userId: who } : undefined },
      status(n) {
        item.status = n
        return this
      },
      json(json) {
        item.response = json
      },
      end() {},
    }
    await api[name]({ params, body, query }, res)
    out[kind].push(item)
  }
try {
  const bm = handler('bookmark', bookmark)
  for (const who of [null, a]) await bm('create', 'post', 'bookmarks', {}, {}, who)
  for (const body of [
    { resourceId: 4, resourceType: '', folder: null },
    { ...resource, folder: 'a'.repeat(256) },
    { ...resource, folder: '🎵'.repeat(128) },
    { ...resource, folder: 'Read' },
    { ...resource, folder: 'changed' },
  ])
    await bm('create', 'post', 'bookmarks', {}, body)
  await bm('create', 'post', 'bookmarks', {}, resource, b)
  for (const query of [
    {},
    { folder: 'Read', offset: '0', limit: '999' },
    { resourceType: 'missing', limit: '-1' },
    { folder: 'changed' },
  ])
    await bm('list', 'get', 'bookmarks', {}, {}, a, query)
  await bm('folders', 'get', 'bookmarks/folders')
  for (const who of [a, b]) {
    await bm('check', 'get', 'bookmarks/check/article/demo', resource, {}, who)
    await bm('del', 'delete', 'bookmarks/article/demo', resource, {}, who)
    await bm('check', 'get', 'bookmarks/check/article/demo', resource, {}, who)
  }
  const f = handler('follow', follow)
  for (const who of [null, a, a, b]) {
    if (who === b) await pool.query("UPDATE follows SET createdAt='2020-01-01 00:00:00'")
    await f('create', 'post', 'follow/post/demo', target, {}, who)
  }
  await f('list', 'get', 'post/demo/followers', target, {}, null)
  await f('list', 'get', 'post/demo/followers', target, {}, a, {
    limit: '1',
    offset: '1',
  })
  await f('following', 'get', 'following', {}, {}, a, { limit: '1000' })
  await f('following', 'get', 'following', {}, {}, null)
  for (const who of [a, b]) {
    await f('checkFollowing', 'get', 'follow/check/post/demo', target, {}, who)
    await f('del', 'delete', 'follow/post/demo', target, {}, who)
    await f('checkFollowing', 'get', 'follow/check/post/demo', target, {}, who)
  }
  const r = handler('reaction', reaction)
  const path = 'article/demo/reactions'
  for (const [type, who] of [
    ['like', null],
    [null, a],
    ['', a],
    ['x'.repeat(51), a],
    ['like', a],
    ['like', a],
    ['star', a],
    ['like', b],
  ])
    await r('create', 'post', path, resource, { type }, who)
  for (const who of [a, b, null]) await r('list', 'get', path, resource, {}, who)
  await r('del', 'delete', path, resource, {}, a, { type: 'like' })
  await r('list', 'get', path, resource)
  await r('del', 'delete', path, resource)
  await r('list', 'get', path, resource)
  reaction.registerReactionResourceAccessPolicy('article', ({ viewerId }) => viewerId === b)
  for (const who of [a, b]) {
    await r('list', 'get', path, resource, {}, who, {}, true)
    await r('create', 'post', path, resource, { type: 'ok' }, who, {}, true)
    await r('del', 'delete', path, resource, {}, who, {}, true)
  }
  console.log(JSON.stringify(out))
} finally {
  await pool.end()
}
