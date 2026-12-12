import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function checkOwnership() {
  const medicationEntry = pathToFileURL(process.argv[2])
  const postgresEntry = pathToFileURL(process.argv[3])
  const express = createRequire(medicationEntry)('express')
  const { setPool, setStore } = await import(
    new URL('../../api-database/dist/index.js', medicationEntry)
  )
  const { createPool, createStore } = await import(postgresEntry)
  const { createMedicationRouter } = await import(medicationEntry)
  const url = process.env.MOLECULE_TEST_POSTGRESQL_URL
  assert.ok(new URL(url).pathname.startsWith('/rust-'))
  const pool = createPool({ connectionString: url })
  const owner = randomUUID()
  const other = randomUUID()
  let server
  try {
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(
      await readFile(new URL('../src/__setup__/medications.sql', medicationEntry), 'utf8'),
    )
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const actor = req.get('x-rust-medicine-fixture')
      if (actor === owner || actor === other) res.locals.session = { userId: actor }
      next()
    })
    app.use('/medications', createMedicationRouter())
    app.use((_error, _req, res, _next) => res.status(500).json({ error: 'Reference failed' }))
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/medications`
    const created = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rust-medicine-fixture': owner },
      body: JSON.stringify({ name: 'rust-synthetic-label', dosage: 'rust-synthetic-dose' }),
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(created.status, 201)
    const row = await created.json()
    assert.equal(row.owner_id, owner)
    const path = `${base}/${row.id}/logs?from=rust-invalid-timestamp`
    const unrelated = await fetch(path, {
      headers: { 'x-rust-medicine-fixture': other },
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(unrelated.status, 404)
    assert.deepEqual(await unrelated.json(), { error: 'Medication not found' })
    const authorized = await fetch(path, {
      headers: { 'x-rust-medicine-fixture': owner },
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(authorized.status, 500)
    await authorized.arrayBuffer()
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
        await pool.query('DELETE FROM medications WHERE owner_id = $1', [owner])
      }
    } finally {
      await pool.end()
    }
  }
}

try {
  await checkOwnership()
  process.stdout.write('Published medication ownership check passed\n')
} catch {
  process.stderr.write('Published medication ownership check failed\n')
  process.exitCode = 1
}
