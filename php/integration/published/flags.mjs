import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
import { createProvider } from '@molecule/api-feature-flags-database'
import { createFeatureFlagRouter } from '@molecule/api-resource-feature-flag'
import express from 'express'
import { once } from 'node:events'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
const flags = createProvider({ tableName: 'runtime_flags' })
const reference = { db: [], routes: [] }
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers.user) res.locals.session = { userId: req.headers.user }
  next()
})
app.use('/flags', createFeatureFlagRouter())
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  await pool.query(
    'CREATE TABLE runtime_flags(id TEXT PRIMARY KEY,name TEXT UNIQUE,enabled INTEGER,description TEXT,rules TEXT,percentage INTEGER,created_at TEXT,updated_at TEXT)',
  )
  const run = async (op, ...args) => {
    const item = { op, args }
    try {
      item.result = (await flags[op](...args)) ?? null
    } catch (e) {
      item.error = e.message
    }
    reference.db.push(item)
  }
  for (const op of ['getFlag', 'isEnabled', 'deleteFlag']) await run(op, 'missing')
  for (const operator of ['eq', 'neq', 'in', 'notIn', 'lt', 'gt', 'invalid']) {
    const value = ['in', 'notIn'].includes(operator) ? [3, 7] : 3
    await run('setFlag', {
      name: 'access',
      enabled: true,
      rules: [{ attribute: 'level', operator, value }],
    })
    for (const level of [null, 2, 3, 4, '3'])
      await run('isEnabled', 'access', { attributes: { level } })
    await run('isEnabled', 'access')
  }
  await run('setFlag', { name: 'beta', description: 'preview', enabled: true, percentage: 37 })
  await run('setFlag', { name: 'disabled', enabled: false })
  await run('getFlag', 'beta')
  for (let i = 0; i < 100; i++) await run('isEnabled', 'beta', { userId: '世界🌱' + i })
  await run('getAllFlags')
  await run('evaluateForUser', 'worker')
  await run('evaluateForUser', 'test', ['beta', 'missing'])
  await run('deleteFlag', 'beta')
  await run('getFlag', 'beta')
  await pool.query(
    'CREATE TABLE feature_flags(id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),user_id TEXT,project_id TEXT,key TEXT,name TEXT,description TEXT,flag_type TEXT,default_value,is_enabled INTEGER,rollout_percentage INTEGER,state TEXT,environment TEXT,stale_days INTEGER,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)',
  )
  await pool.query(
    'CREATE TABLE feature_flag_targeting_rules(id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),flag_id TEXT,attribute TEXT,operator TEXT,value,serve_value,priority INTEGER,description TEXT)',
  )
  const a = '11111111-1234-4234-8234-111111111111',
    b = '22222222-1234-4234-8234-222222222222'
  const http = async (method, path = '', body = undefined, user = a) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/flags' + path, {
      method,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(user ? { user } : {}) },
    })
    const result = response.status === 204 ? null : await response.json()
    reference.routes.push({ method, path, body, user, status: response.status, result })
    return result
  }
  await http('GET', '', undefined, null)
  for (const payload of [
    {},
    {
      key: 'bad key',
      name: '',
      flag_type: 'nope',
      is_enabled: 0,
      rollout_percentage: 101,
      stale_days: -2,
    },
    { key: 'A', name: 'abc', project_id: 'invalid', stale_days: 1.5 },
  ])
    await http('POST', '', payload)
  const created = await http('POST', '', { key: 'x.abc', name: 'Test', extra: true })
  const path = '/' + created.id
  for (const who of [a, b]) await http('GET', path, undefined, who)
  await http('GET', '?state=broken&limit=201&page=0')
  await http('GET', '?limit=2&environment=production')
  for (const who of [a, b])
    await http('PUT', path, { state: 'on', is_enabled: true, rollout_percentage: 62 }, who)
  await http('GET', '?state=off')
  await http('POST', path + '/rules', {})
  const rule = await http('POST', path + '/rules', {
    attribute: 'plan',
    operator: 'eq',
    value: 'pro',
  })
  await http('POST', path + '/rules', {
    attribute: 'region',
    operator: 'eq',
    value: 'eu',
    priority: 10,
  })
  for (const who of [a, b]) await http('GET', path + '/rules', undefined, who)
  for (const who of [b, a, a]) await http('DELETE', path + '/rules/' + rule.id, undefined, who)
  for (const who of [b, a, a]) await http('DELETE', path, undefined, who)
  console.log(JSON.stringify(reference))
} finally {
  server.close()
  await pool.end()
}
