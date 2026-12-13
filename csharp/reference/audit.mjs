import { text as readStdin } from 'node:stream/consumers'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setStore } from '@molecule/api-database'
import { createProvider as fileProvider } from '@molecule/api-audit-file'
import { createProvider as dbProvider } from '@molecule/api-audit-database'
const { directory, entries, rows } = JSON.parse(await readStdin(process.stdin))
const { createStore } = await import(
  new URL('./store.js', import.meta.resolve('@molecule/api-database-sqlite'))
)
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE events(id TEXT PRIMARY KEY, actor TEXT, action TEXT, resource TEXT, resource_id TEXT, details TEXT, ip TEXT, user_agent TEXT, timestamp TEXT)',
)
const store = createStore({
  async query(sql, params = []) {
    const stmt = db.prepare(sql)
    if (stmt.columns().length) {
      const rows = stmt.all(...params)
      return { rows, rowCount: rows.length }
    }
    return { rows: [], rowCount: stmt.run(...params).changes }
  },
})
setStore(store)
const database = dbProvider({ tableName: 'events' })
const file = fileProvider({ directory, filePrefix: 'history', maxFileSize: 1 })
for (const row of rows) await store.create('events', row)
const queries = [
  {},
  { actor: 'guest' },
  { action: 'edit' },
  { resource: 'user' },
  { resourceId: 'z' },
  { actor: 'owner', action: 'edit' },
  { resource: 'none' },
  { startDate: new Date('2024-01-02') },
  { endDate: new Date('2024-01-02') },
  { startDate: new Date('2024-01-02'), endDate: new Date('2024-01-02') },
]
const cases = []
for (const [kind, provider] of Object.entries({ file, database })) {
  for (const filter of queries)
    for (const page of [
      {},
      { page: 1, perPage: 3 },
      { page: 3, perPage: 2 },
      { page: 23, perPage: 3 },
    ]) {
      const query = { ...filter, ...page }
      cases.push({
        kind,
        query,
        result: await provider.query(query),
        json: (await provider.export(query, 'json')).toString(),
        csv: (await provider.export(query, 'csv')).toString(),
      })
    }
}
for (const entry of entries) await database.log(entry)
const inserted = db
  .prepare('SELECT * FROM events WHERE timestamp > ? ORDER BY rowid')
  .all('2024-02-01')
const before = readdirSync(directory).length
await Promise.all(entries.map((e) => file.log(e)))
const after = readdirSync(directory).length
const errors = []
for (const args of [
  { filePrefix: '../x' },
  { filePrefix: '' },
  { filePrefix: '.hidden' },
  { maxFileSize: 0 },
  { maxFileSize: -1 },
]) {
  try {
    fileProvider(args)
  } catch (e) {
    errors.push({ args, error: e.message })
  }
}
console.log(
  JSON.stringify({
    cases,
    errors,
    inserted,
    rotated: after - before,
    appended: await file.query({ perPage: 100 }),
  }),
)
