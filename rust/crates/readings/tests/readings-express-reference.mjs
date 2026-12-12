import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [readingPath, postgresPath, workflow, ownerIds, preserveRows] = process.argv.slice(2)
const databaseUrl = new URL(process.env.DATABASE_URL)
assert(databaseUrl.pathname.startsWith('/rust-'))
const readingsModule = pathToFileURL(readingPath)
const express = createRequire(readingPath)('express')
const { createReadingsRouter, countReadings } = await import(readingsModule)
const { pool, store, closeDefaultPool } = await import(pathToFileURL(postgresPath))
const { setPool, setStore } = await import(
  new URL('../../api-database/dist/index.js', readingsModule)
)
setPool(pool)
setStore(store)

const cases = JSON.parse(workflow)
const owners = JSON.parse(ownerIds)
const app = express()
app.use(express.json())
app.use(
  '/readings',
  (req, res, next) => {
    const principal = req.get('x-rust-principal')
    if (principal === '0' || principal === '1') {
      res.locals.session = { userId: owners[Number(principal)] }
    }
    next()
  },
  createReadingsRouter(),
)
const server = app.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  if (preserveRows) {
    const schema = /^-c search_path=(rust_readings_[0-9a-f]{32})$/.exec(
      databaseUrl.searchParams.get('options') ?? '',
    )?.[1]
    assert(schema)
    const { rows } = await pool.query('SELECT current_schema() AS schema')
    assert.equal(rows[0].schema, schema)
  }
  const origin = `http://127.0.0.1:${server.address().port}`
  const responses = []
  for (const [method, path, principal, body] of cases) {
    const headers = { 'content-type': 'application/json' }
    if (principal !== null) headers['x-rust-principal'] = String(principal)
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(3000),
    })
    const data = await response.json()
    if (response.status === 201 && !path.endsWith('/bulk')) {
      assert.match(data.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
      assert.equal(data.owner_id, owners[principal])
      delete data.id
      data.owner_id = principal
    }
    responses.push([response.status, data])
  }
  process.stdout.write(
    JSON.stringify({ responses, counts: await Promise.all(owners.map(countReadings)) }),
  )
} finally {
  server.closeAllConnections()
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  try {
    if (!preserveRows) {
      await pool.query('DELETE FROM readings WHERE owner_id IN ($1, $2)', owners)
    }
  } finally {
    await closeDefaultPool()
  }
}
