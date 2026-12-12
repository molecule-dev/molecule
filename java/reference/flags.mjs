import { DatabaseSync } from 'node:sqlite'
import * as flags from '@molecule/api-feature-flags'
import { createProvider } from '@molecule/api-feature-flags-database'
import { setStore } from '@molecule/api-database'
import { strict as assert } from 'node:assert'
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE feature_flags (id TEXT PRIMARY KEY, name TEXT UNIQUE, enabled INTEGER, description TEXT, rules TEXT, percentage REAL, created_at TEXT, updated_at TEXT)',
)
const values = (obj) => Object.values(obj).map((v) => (typeof v === 'boolean' ? Number(v) : v))
setStore({
  async findMany(table, options) {
    assert.equal(table, 'feature_flags')
    const clause = options.where?.[0]
    let sql = 'SELECT * FROM feature_flags'
    if (clause) sql += ' WHERE name = ?'
    if (options.orderBy) sql += ' ORDER BY name'
    if (clause?.operator === 'in')
      return db
        .prepare('SELECT * FROM feature_flags')
        .all()
        .filter((r) => clause.value.includes(r.name))
    return db.prepare(sql).all(...(clause ? [clause.value] : []))
  },
  async create(table, obj) {
    assert.equal(table, 'feature_flags')
    db.prepare(
      'INSERT INTO feature_flags (' +
        Object.keys(obj).join(',') +
        ') VALUES (' +
        Object.keys(obj)
          .map(() => '?')
          .join(',') +
        ')',
    ).run(...values(obj))
  },
  async updateById(table, id, obj) {
    assert.equal(table, 'feature_flags')
    db.prepare(
      'UPDATE feature_flags SET ' +
        Object.keys(obj)
          .map((k) => k + '=?')
          .join(',') +
        ' WHERE id=?',
    ).run(...values(obj), id)
  },
  async deleteById(table, id) {
    assert.equal(table, 'feature_flags')
    db.prepare('DELETE FROM feature_flags WHERE id=?').run(id)
  },
})
const rows = [flags.hasProvider()]
try {
  flags.getProvider()
} catch (e) {
  rows.push(e.message)
}
const provider = createProvider()
flags.setProvider(provider)
rows.push(
  flags.hasProvider(),
  flags.getProvider() === provider,
  await flags.getFlag('missing'),
  await flags.isEnabled('missing'),
)
const first = await flags.setFlag({ name: 'roll', enabled: false, description: 'hidden' })
rows.push(first.description, await flags.isEnabled('roll'))
const next = await flags.setFlag({ name: 'roll', enabled: true, percentage: 37 })
rows.push(first.createdAt.getTime() === next.createdAt.getTime(), next.description ?? null)
for (let i = 0; i < 150; i++) rows.push(await flags.isEnabled('roll', { userId: '用户🍵' + i }))
for (const [operator, value] of [
  ['eq', 3],
  ['neq', 3],
  ['gt', 3],
  ['lt', 3],
  ['in', [2, 3]],
  ['notIn', [2, 3]],
]) {
  const rules = [{ attribute: 'x', operator, value }]
  await flags.setFlag({ name: 'access', enabled: true, rules })
  rows.push((await flags.getFlag('access')).rules, await flags.isEnabled('access'))
  for (const x of [undefined, 2, 3, 4, '3'])
    rows.push(await flags.isEnabled('access', { attributes: { x } }))
}
rows.push(
  (await flags.getAllFlags()).map((f) => f.name),
  await flags.evaluateForUser('u'),
  await flags.evaluateForUser('u', ['roll', 'unknown']),
)
await flags.deleteFlag('roll')
try {
  await flags.deleteFlag('roll')
} catch (e) {
  rows.push(e.message)
}
db.close()
console.log(JSON.stringify(rows))
