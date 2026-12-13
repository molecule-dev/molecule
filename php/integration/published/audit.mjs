import { createProvider } from '@molecule/api-audit-database'
import { setPool, setStore, findMany, create } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
const table = 'audit_log'
const schema =
  'CREATE TABLE audit_log (id TEXT PRIMARY KEY, actor TEXT, action TEXT, resource TEXT, resource_id TEXT, details TEXT, ip TEXT, user_agent TEXT, timestamp TEXT)'
await pool.query(schema)
const api = createProvider()
const sample = {
  actor: 'a',
  resource: 'asset',
  action: 'open',
  resourceId: '1',
  details: { name: 'hello, "there"', label: '🚀' },
  ip: '127.0.0.1',
  userAgent: 'test\nagent',
}
await api.log(sample)
await api.log({ actor: 'b', resource: 'asset', action: 'edit' })
const old = {
  actor: 'c',
  resource: 'person',
  action: 'edit',
  timestamp: '2023-04-01T00:00:00.000Z',
}
for (const id of ['abc', 'def']) await create(table, { id, ...old })
const rows = await findMany(table, {})
const cases = []
for (const options of [
  {},
  { resourceId: '1' },
  { resource: 'asset' },
  { action: 'edit' },
  { actor: 'b' },
  { actor: 'missing' },
  { page: 2, perPage: 1 },
  { startDate: new Date('2023-04-01Z'), endDate: new Date('2023-04-02Z') },
]) {
  cases.push({
    options,
    result: await api.query(options),
    csv: (await api.export(options, 'csv')).toString(),
    json: (await api.export(options, 'json')).toString(),
  })
}
console.log(JSON.stringify({ sample, schema, rows, cases }))
await pool.end()
