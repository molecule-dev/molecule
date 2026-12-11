import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [fixture] = process.argv.slice(2)
const moduleDir = pathToFileURL(join(fixture, 'node_modules/@molecule/'))
const load = (name) => import(new URL(`${name}/dist/index.js`, moduleDir))
const { createPool, createStore } = await load('api-database-postgresql')
const { setPool, setStore } = await load('api-database')
const { createFeatureFlagRouter } = await load('api-resource-feature-flag')
const express = createRequire(new URL('api-resource-feature-flag/package.json', moduleDir))(
  'express',
)
const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
assert.ok(endpoint.pathname.startsWith('/rust-'))
const schema = `rust-flag-${randomUUID()}`
const admin = createPool({ connectionString: endpoint.href })
endpoint.searchParams.set('options', `-c search_path="${schema}"`)
const pool = createPool({ connectionString: endpoint.href })
const owner = randomUUID()
const stranger = randomUUID()
let server, createdSchema

try {
  await admin.query(`CREATE SCHEMA "${schema}"`)
  createdSchema = true
  await pool.query(
    await readFile(
      new URL('api-resource-feature-flag/src/__setup__/feature_flags.sql', moduleDir),
      'utf8',
    ),
  )
  setPool(pool)
  setStore(createStore(pool))
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const actor = req.header('X-Rust-Flag-Fixture-Actor')
    if (actor === owner || actor === stranger) res.locals.session = { userId: actor }
    next()
  })
  app.use('/flags', createFeatureFlagRouter())
  const driverErrors = []
  app.use((error, _req, res, _next) => {
    driverErrors.push(error.code)
    res.status(500).json({ error: 'Database rejected the fixture request.' })
  })
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')

  async function request(path, method, user, body) {
    const headers = {}
    if (user) headers['x-rust-flag-fixture-actor'] = user
    if (body) headers['content-type'] = 'application/json'
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
    })
    return [response.status, response.status === 204 ? null : await response.json()]
  }

  const key = `rust-flag-${randomUUID()}`
  const name = `rust-${'💚'.repeat(250)}`
  assert.deepEqual(await request('/flags', 'GET'), [401, { error: 'Unauthorized.' }])
  assert.deepEqual(await request('/flags', 'POST', owner, { key, name: `${name}💚` }), [
    400,
    {
      error: 'Validation failed',
      errors: [
        {
          field: 'name',
          code: 'too_big',
          message: 'Too big: expected string to have <=255 characters',
        },
      ],
    },
  ])
  const [created, flag] = await request('/flags', 'POST', owner, { key, name, user_id: stranger })
  assert.equal(created, 201)
  assert.equal(flag.user_id, owner)
  assert.equal(flag.name, name)
  assert.equal(flag.default_value, false)
  assert.equal(flag.state, 'off')
  assert.equal(flag.environment, 'production')
  const path = `/flags/${flag.id}`
  assert.deepEqual(await request(path, 'GET', owner), [200, flag])
  assert.deepEqual(await request(path, 'GET', stranger), [404, { error: 'Flag not found' }])
  const [patch, updated] = await request(path, 'PUT', owner, {
    state: 'on',
    is_enabled: true,
    default_value: null,
  })
  assert.equal(patch, 200)
  assert.equal(updated.state, 'on')
  assert.equal(updated.default_value, null)
  assert.deepEqual(await request('/flags?state=on&limit=0x1&page=0b1', 'GET', owner), [
    200,
    {
      data: [updated],
      total: 1,
      page: 1,
      limit: 1,
    },
  ])
  const ruleInput = {
    attribute: 'plan',
    operator: 'eq',
    value: { plan: 'rust-pro' },
    serve_value: true,
    priority: 0,
  }
  assert.deepEqual(await request(`${path}/rules`, 'POST', stranger, ruleInput), [
    404,
    { error: 'Flag not found' },
  ])
  const [stringRuleStatus] = await request(`${path}/rules`, 'POST', owner, {
    ...ruleInput,
    value: 'rust-pro',
  })
  assert.equal(stringRuleStatus, 500)
  assert.deepEqual(driverErrors, ['22P02'])
  const [ruleStatus, rule] = await request(`${path}/rules`, 'POST', owner, ruleInput)
  assert.equal(ruleStatus, 201)
  assert.deepEqual(rule.value, ruleInput.value)
  assert.equal(rule.serve_value, true)
  assert.equal(rule.priority, 0)
  assert.deepEqual(await request(`${path}/rules`, 'GET', owner), [200, [rule]])
  assert.deepEqual(await request(`${path}/rules/${rule.id}`, 'DELETE', stranger), [
    404,
    { error: 'Rule not found' },
  ])
  assert.deepEqual(await request(`${path}/rules/${rule.id}`, 'DELETE', owner), [204, null])
  assert.deepEqual(await request(`${path}/rules`, 'GET', owner), [200, []])
  assert.deepEqual(await request(path, 'DELETE', owner), [204, null])
  assert.deepEqual(await request(path, 'GET', owner), [404, { error: 'Flag not found' }])
  const rows = await pool.query('SELECT id FROM feature_flags')
  assert.deepEqual(rows.rows, [])
} catch (error) {
  const frame = error instanceof Error && error.stack?.match(/feature-flag-reference\.mjs:\d+/)?.[0]
  process.stderr.write(`Published Feature Flag contract failed${frame ? ` at ${frame}` : ''}.\n`)
  process.exitCode = 1
} finally {
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  await pool.end()
  if (createdSchema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
  await admin.end()
}
