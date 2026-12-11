import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function verify() {
  const entry = pathToFileURL(process.argv[2])
  const { createFirmwareRouter } = await import(entry)
  const express = createRequire(entry)('express')
  const { createPool, createStore } = await import(pathToFileURL(process.argv[3]))
  const { setPool, setStore } = await import(new URL('../../api-database/dist/index.js', entry))
  const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
  assert.ok(endpoint.pathname.startsWith('/rust-'))
  const admin = createPool({ connectionString: endpoint.href })
  const schema = `rust-firmware-${randomUUID()}`
  const [owner, other, first, second, foreign, fleet] = Array.from({ length: 6 }, () =>
    randomUUID(),
  )
  let server
  let pool
  let ownsSchema = false
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`)
    ownsSchema = true
    endpoint.searchParams.set('options', `-c search_path="${schema}"`)
    pool = createPool({ connectionString: endpoint.href })
    setPool(pool)
    setStore(createStore(pool))
    await pool.query(await readFile(new URL('../src/__setup__/firmware.sql', entry), 'utf8'))
    await pool.query(`CREATE TABLE IF NOT EXISTS iot_devices (
        id UUID PRIMARY KEY, owner_id UUID NOT NULL, firmware_version TEXT, updated_at TIMESTAMPTZ
      ); CREATE TABLE IF NOT EXISTS fleets (id UUID PRIMARY KEY, owner_id UUID NOT NULL);
      CREATE TABLE IF NOT EXISTS fleet_memberships (
        fleet_id UUID NOT NULL, device_id UUID NOT NULL, PRIMARY KEY(fleet_id, device_id)
      ); CREATE TABLE IF NOT EXISTS device_commands (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), device_id UUID NOT NULL, command_type TEXT NOT NULL,
        payload JSONB NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL, result JSONB, error_message TEXT,
        acknowledged_at TIMESTAMPTZ, completed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
      )`)
    await pool.query('INSERT INTO iot_devices(id, owner_id) VALUES ($1,$4), ($2,$4), ($3,$5)', [
      first,
      second,
      foreign,
      owner,
      other,
    ])
    await pool.query('INSERT INTO fleets(id, owner_id) VALUES ($1, $2)', [fleet, owner])
    await pool.query('INSERT INTO fleet_memberships(fleet_id, device_id) VALUES ($1,$2), ($1,$3)', [
      fleet,
      second,
      foreign,
    ])

    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      const role = req.header('x-rust-firmware-role')
      if (role === 'owner' || role === 'other')
        res.locals.session = { userId: role === 'owner' ? owner : other }
      next()
    })
    const devices = {
      'rust-first': { deviceId: first, ownerId: owner },
      'rust-second': { deviceId: second, ownerId: owner },
      'rust-wrong-owner': { deviceId: first, ownerId: other },
    }
    const router = createFirmwareRouter({
      requireDeviceToken(req, res, next) {
        res.locals.deviceAuth = devices[req.header('x-rust-firmware-role')]
        next()
      },
    })
    app.use('/firmware', router)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    async function call(path, method = 'GET', role = 'owner', body) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-rust-firmware-role': role },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      })
      return { status: response.status, headers: response.headers, body: await response.json() }
    }

    const root = '/firmware'
    assert.equal((await call(root, 'GET', 'anonymous')).status, 401)
    const input = {
      version: 'rust-1.2.3',
      device_type: 'rust-sensor',
      download_url: 'https://example.test/rust-firmware.bin',
      checksum: 'rust-checksum',
      file_size: '42',
    }
    const created = await call(root, 'POST', 'owner', input)
    assert.equal(created.status, 201)
    assert.deepEqual([created.body.file_size, created.body.status], [42, 'draft'])
    const id = created.body.id
    const path = `${root}/${id}`
    assert.equal((await call(path, 'GET', 'other')).status, 404)
    assert.equal((await call(path, 'PUT', 'other', { release_notes: 'rust denied' })).status, 404)
    assert.equal(
      (await call(path, 'PUT', 'owner', { release_notes: 'rust revised' })).body.release_notes,
      'rust revised',
    )
    const listed = await call(`${root}?page=1e0&limit=0x1&status=draft`)
    assert.equal(listed.status, 200)
    assert.deepEqual(
      listed.body.map((firmware) => firmware.id),
      [id],
    )
    const invalidPage = await call(`${root}?limit=1&limit=2`)
    assert.equal(invalidPage.status, 400)
    assert.deepEqual(invalidPage.body.errors[0], {
      field: 'limit',
      message: 'Invalid input: expected number, received NaN',
      code: 'invalid_type',
    })

    const rolloutInput = {
      firmware_id: id,
      device_ids: [first, first, foreign],
      fleet_id: fleet,
      strategy: 'canary',
    }
    const rollouts = `${root}/rollouts`
    assert.equal((await call(rollouts, 'POST', 'other', rolloutInput)).status, 404)
    assert.equal(
      (await call(rollouts, 'POST', 'owner', rolloutInput)).body.error,
      'Firmware must be published before rollout.',
    )
    assert.equal((await call(`${path}/publish`, 'POST')).body.status, 'published')
    assert.equal(
      (await call(rollouts, 'POST', 'owner', { firmware_id: id, device_ids: [foreign] })).status,
      400,
    )
    const active = await call(rollouts, 'POST', 'owner', rolloutInput)
    assert.equal(active.status, 201)
    assert.deepEqual(active.body.device_ids, [first, second])
    assert.deepEqual([active.body.target_count, active.body.strategy], [2, 'canary'])
    const rolloutList = `${rollouts}/list?firmware_id=${id}&page=1e0&limit=0x1`
    assert.deepEqual((await call(rolloutList, 'GET', 'other')).body, [])
    const commands = await pool.query(
      'SELECT device_id, payload FROM device_commands WHERE device_id IN ($1,$2,$3)',
      [first, second, foreign],
    )
    assert.equal(commands.rows.length, 2)
    assert.ok(
      commands.rows.every(
        ({ payload }) => payload.firmware_id === id && payload.rollout_id === active.body.id,
      ),
    )

    const report = (device) => `${rollouts}/${active.body.id}/devices/${device}/status`
    for (const [role, status] of [
      ['owner', 401],
      ['rust-second', 403],
      ['rust-wrong-owner', 404],
    ]) {
      const refusal = await call(report(first), 'POST', role, { status: 'completed' })
      assert.equal(refusal.status, status)
      assert.equal(refusal.headers.get('cache-control'), 'no-store')
    }
    assert.equal(
      (await call(report(first), 'POST', 'rust-first', { status: 'invalid' })).status,
      400,
    )
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(
        (await call(report(first), 'POST', 'rust-first', { status: 'completed' })).body,
        { ok: true },
      )
    }
    assert.equal((await call(rolloutList)).body[0].progress_percent, 50)
    assert.deepEqual(
      (
        await call(report(second), 'POST', 'rust-second', {
          status: 'failed',
          error_message: 'rust report',
        })
      ).body,
      { ok: true },
    )
    const final = (await call(rolloutList)).body[0]
    assert.deepEqual(
      [final.completed_count, final.failed_count, final.progress_percent, final.status],
      [1, 1, 100, 'failed'],
    )
    const upgraded = await pool.query('SELECT firmware_version FROM iot_devices WHERE id = $1', [
      first,
    ])
    const unchanged = await pool.query('SELECT firmware_version FROM iot_devices WHERE id = $1', [
      second,
    ])
    assert.equal(upgraded.rows[0].firmware_version, input.version)
    assert.equal(unchanged.rows[0].firmware_version, null)
    // Record the published response to a conflicting terminal report separately.
    assert.equal(
      (await call(report(second), 'POST', 'rust-second', { status: 'completed' })).status,
      200,
    )
    const changed = (await call(rolloutList)).body[0]
    assert.deepEqual(
      [changed.completed_count, changed.failed_count, changed.status],
      [2, 0, 'completed'],
    )
  } finally {
    try {
      if (server) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
      await pool?.end()
    } finally {
      try {
        if (ownsSchema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      } finally {
        await admin.end()
      }
    }
  }
}

try {
  await verify()
  process.stdout.write('Published firmware visibility, rollout, and device reports passed\n')
} catch {
  process.stderr.write('Published firmware rollout or device-report contract failed\n')
  process.exitCode = 1
}
