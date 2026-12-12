import { createProvider } from '@molecule/api-notification-center-database'
import * as api from '@molecule/api-notification-center'
import { setStore } from '@molecule/api-database'
import assert from 'node:assert/strict'
export function installStore(ids, dates = new Map()) {
  const tables = { notifications: [], notification_preferences: [], notifications_preferences: [] }
  const matches = (conditions) => (row) =>
    conditions.every(({ field, operator, value }) => operator === '=' && row[field] === value)
  setStore({
    create: (table, data) => {
      if (table === 'notifications') {
        const id = ids.shift()
        data.id = id
        if (dates.has(id)) data.created_at = dates.get(id)
      }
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
        .sort(
          (a, b) =>
            String(b.created_at).localeCompare(String(a.created_at)) || (a.id > b.id ? -1 : 1),
        )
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
}
