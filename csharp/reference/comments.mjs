import * as api from '@molecule/api-resource-comment'
import { setStore } from '@molecule/api-database'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
const tables = { comments: [], comment_numbers: [] }
const rows = (table, where = []) =>
  tables[table].filter((row) =>
    where.every(({ field, operator, value }) => {
      if (operator === 'is_null') return row[field] === null
      if (operator === 'in') return value.includes(row[field])
      assert.equal(operator, '=')
      return row[field] === value
    }),
  )
let tick = 0
setStore({
  findById: (table, id) => tables[table].find((row) => row.id === id) ?? null,
  findOne: (table, where) => rows(table, where)[0] ?? null,
  findMany: (table, { where, orderBy = [], limit, offset = 0 }) => {
    const result = rows(table, where)
    for (const { field, direction } of orderBy)
      result.sort((a, b) => (a[field] < b[field] ? -1 : 1) * (direction === 'asc' ? 1 : -1))
    return result.slice(offset, limit === undefined ? undefined : offset + limit)
  },
  count: (table, where) => rows(table, where).length,
  create: (table, item) => {
    const now = new Date(++tick).toISOString()
    const data = { id: randomUUID(), ...item, createdAt: now, updatedAt: now }
    tables[table].push(data)
    return { data, affected: 1 }
  },
  updateById: (table, id, item) => {
    const data = tables[table].find((row) => row.id === id)
    Object.assign(data, item)
    return { data, affected: 1 }
  },
  deleteById: (table, id) => {
    tables[table] = tables[table].filter((row) => row.id !== id)
    return { affected: 1 }
  },
})
const resource = { resourceType: 'project', resourceId: 'sample' }
const output = []
async function run(name, params, body, userId = 'user', query = {}) {
  let code = 200,
    result = null
  const res = {
    locals: { session: { userId } },
    status(n) {
      code = n
      return this
    },
    json(v) {
      result = v
    },
    end() {},
  }
  await api[name]({ body, params, query }, res)
  output.push([
    code,
    JSON.parse(
      JSON.stringify(result, (key, v) =>
        ['createdAt', 'updatedAt', 'id', 'userId', 'editedAt', 'parentId'].includes(key) &&
        v != null
          ? 'present'
          : v,
      ),
    ),
  ])
  return result
}
await run('create', resource, {}, null)
for (const body of [
  {},
  { body: '' },
  { body: 1, parentId: 'bad', authorName: '' },
  { body: 'x'.repeat(10001), authorName: 'x'.repeat(121) },
])
  await run('create', resource, body)
const first = await run('create', resource, { body: ' first ', authorName: 'ignored' })
const params = { commentId: first.id }
await run('create', resource, { body: 'reply', parentId: first.id })
await run('create', resource, { body: 'third' })
await run('list', resource)
await run('list', resource, null, 'user', { limit: '1abc', offset: '1' })
await run('replies', params, null, 'user', { limit: '900', offset: '-3' })
await run('commentCount', resource)
await run('read', params)
await run('update', params, { body: ' ' })
await run('update', params, { body: 'edited' }, 'other')
await run('del', params, null, 'other')
await run('update', params, { body: ' edited ' })
api.registerResourceAccessPolicy('unknown', () => true)
await run('list', resource)
await run('read', params)
await run('create', resource, { body: 'denied' })
api.registerResourceAccessPolicy('*', ({ action }) => action === 'moderate')
await run('del', params, null, 'other')
api.clearResourceAccessPolicies()
await run('read', params)
console.log(JSON.stringify(output))
