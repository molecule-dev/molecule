import { createProvider } from '@molecule/api-notification-center-database'
import * as api from '@molecule/api-notification-center'
import { setStore } from '@molecule/api-database'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const { ids, bulk, queries, patches } = JSON.parse(readFileSync(0, 'utf8'))
const Original = Date
globalThis.Date = class extends Original {
  constructor(...args) {
    super(...(args.length ? args : [1800000015000]))
  }
}
const tables = { notifications: [], notification_preferences: [] }
const matches = (conditions) => (row) =>
  conditions.every(({ field, operator, value }) => operator === '=' && row[field] === value)
setStore({
  create: (table, data) => {
    if (table === 'notifications') data.id = ids.shift()
    tables[table].push(data)
    return { data }
  },
  findOne: (table, conditions) => tables[table].find(matches(conditions)),
  findMany: (table, { where, orderBy, limit, offset }) => {
    assert.deepEqual(orderBy, [
      { field: 'created_at', direction: 'desc' },
      { field: 'id', direction: 'desc' },
    ])
    return tables[table]
      .filter(matches(where))
      .sort((a, b) => (a.id > b.id ? -1 : 1))
      .slice(offset, offset + limit)
  },
  count: (table, where) => tables[table].filter(matches(where)).length,
  updateMany: (table, where, patch) => {
    const rows = tables[table].filter(matches(where))
    rows.forEach((row) => Object.assign(row, patch))
    return { affected: rows.length }
  },
  deleteMany: (table, where) => {
    const count = tables[table].length
    tables[table] = tables[table].filter((row) => !matches(where)(row))
    return { affected: count - tables[table].length }
  },
})
api.setProvider(createProvider())
const result = []
const first = await api.send('a', bulk[0].notification)
result.push(first, await api.sendBulk(bulk.slice(1)), await api.sendBulk([]))
assert.equal(ids.length, 0)
for (const who of ['b', 'a']) {
  result.push(
    await api.getUnreadCount(who),
    await api.markRead(who, first.id),
    await api.getUnreadCount(who),
  )
  for (const query of queries) result.push(await api.getAll(who, query))
  result.push(
    await api.deleteNotification(who, first.id),
    await api.deleteNotification(who, first.id),
  )
  await api.markAllRead(who)
  result.push(await api.getAll(who), await api.getUnreadCount(who), await api.getPreferences(who))
  for (const patch of patches) {
    await api.setPreferences(who, patch)
    result.push(await api.getPreferences(who))
  }
}
console.log(JSON.stringify(result))
