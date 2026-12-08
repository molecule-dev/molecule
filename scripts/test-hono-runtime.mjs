import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { log } from 'node:console'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'

import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import pg from 'pg'

import { translateDdlToSqlite } from '@molecule/api-database-sqlite/utilities.js'
import { createJWTAuthClient } from '@molecule/app-auth'
import { createFetchClient } from '@molecule/app-http'

const runtime = process.argv[2]
assert.ok(['node', 'bun', 'deno', 'cloudflare-workers'].includes(runtime), 'Choose one runtime.')

const jwtSecret = randomBytes(32).toString('hex')
const cookieSecret = randomBytes(32).toString('hex')
const encryptionKey = randomBytes(32).toString('hex')
const socket = createServer()
await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve))
const { port } = socket.address()
await new Promise((resolve) => socket.close(resolve))

/** Runs the same account, auth, cookie, CORS, error, and database checks against a live server. */
async function check(url, database) {
  const api = url + '/api'
  const headers = { origin: 'https://app.example.test' }
  const health = await fetch(url + '/health')
  assert.equal(health.status, 200)
  assert.equal((await health.json()).status, 'ok')
  assert.equal(health.headers.get('x-frame-options'), 'DENY')

  const preflight = await fetch(api + '/users', {
    method: 'OPTIONS',
    headers: {
      ...headers,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), headers.origin)
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true')
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization,content-type')
  const denied = await fetch(api + '/users', {
    method: 'OPTIONS',
    headers: { origin: 'https://other.example.test', 'access-control-request-method': 'POST' },
  })
  assert.equal(denied.headers.get('access-control-allow-origin'), null)

  const signed = await fetch(api + '/conformance/signed-cookie')
  const cookie = signed.headers.getSetCookie()[0].split(';')[0]
  const mac = createHmac('sha256', cookieSecret).update('molecule').digest('base64').slice(0, -1)
  assert.ok(
    cookie === 'hono-proof=' + encodeURIComponent('s:molecule.' + mac),
    'Express cookie wire format',
  )
  const parsed = await fetch(api + '/conformance/read-signed-cookie', { headers: { cookie } })
  assert.deepEqual(await parsed.json(), { 'hono-proof': 'molecule' })
  const invalid = await fetch(api + '/conformance/read-signed-cookie', {
    headers: { cookie: cookie + 'a' },
  })
  assert.deepEqual(await invalid.json(), { 'hono-proof': false })
  const unauthorized = await fetch(api + '/conformance/unauthorized')
  assert.equal(unauthorized.status, 401)
  assert.equal(await unauthorized.text(), 'Unauthorized.')
  const serverError = await fetch(api + '/conformance/error')
  assert.equal(serverError.status, 500)
  assert.equal(await serverError.text(), '{"error":"Internal Server Error"}')

  const proof = await fetch(api + '/conformance/crypto')
  assert.deepEqual(await proof.json(), { value: 'molecule' })
  const binding = await fetch(api + '/conformance/binding')
  assert.deepEqual(await binding.json(), { left_value: 'left', marker: '$3', right_value: 'right' })

  const auth = createJWTAuthClient({
    baseURL: api,
    storage: 'memory',
    autoRefresh: false,
    loginEndpoint: '/users/log-in',
    registerEndpoint: '/users',
    profileEndpoint: (user) => '/users/' + user.id,
  })
  const slug = 'hono-' + randomUUID().slice(0, 8)
  const credentials = { email: slug + '@example.test', password: randomBytes(18).toString('hex') }
  try {
    await auth.register({ ...credentials, username: slug })
    const login = await auth.login(credentials)
    assert.equal(login.user.email, credentials.email, 'Molecule client can sign up and sign in')
    const user = login.user
    const token = auth.getAccessToken()
    assert.ok(token, 'Molecule client received a session token')
    const bearer = { authorization: 'Bearer ' + token }
    const client = createFetchClient({ baseURL: api })
    assert.equal((await client.get('/users/me', { headers: bearer })).data.props.id, user.id)
    assert.equal((await auth.updateProfile({ name: 'Hono updated' })).name, 'Hono updated')
    assert.ok(
      (await client.get('/devices', { headers: bearer })).data,
      'can list authenticated devices',
    )

    const session = await fetch(api + '/users/me', { headers: { cookie: 'token=' + token } })
    assert.equal(session.status, 200, 'cookie authenticates the unchanged resource')
    assert.equal(
      (await session.json()).accessToken,
      undefined,
      'cookie session never exposes token',
    )

    const task = await client.post('/tasks', { title: slug }, { headers: bearer })
    assert.equal(task.status, 201)
    const taskPath = '/tasks/' + task.data.id
    assert.equal((await client.get(taskPath, { headers: bearer })).data.title, slug)
    const renamed = slug + '-updated'
    assert.equal(
      (await client.put(taskPath, { title: renamed }, { headers: bearer })).data.title,
      renamed,
    )
    assert.equal((await client.delete(taskPath, { headers: bearer })).status, 204)

    await auth.logout()
    assert.equal(
      (await fetch(api + '/users/me', { headers: bearer })).status,
      401,
      'logout revokes the device',
    )
    await auth.login(credentials)
    bearer.authorization = 'Bearer ' + auth.getAccessToken()
    const deletion = await fetch(api + '/users/' + user.id, { method: 'DELETE', headers: bearer })
    assert.ok(deletion.ok, 'can delete own account')
    const revoked = await fetch(api + '/users/me', { headers: bearer })
    assert.equal(revoked.status, 401, 'old session is rejected after account deletion')
  } finally {
    auth.destroy()
  }
  log(
    `PASS ${runtime} / ${database}: auth, sessions, CRUD, CORS, signed cookies, errors, crypto and SQL`,
  )
}

/** Bundles the application and runs checks against a real local Workers isolate with D1. */
async function worker() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./hono-conformance/worker.mjs', import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker'],
    external: ['node:*'],
  })
  const mf = new Miniflare({
    host: '127.0.0.1',
    port,
    modules: [{ type: 'ESModule', path: 'hono-worker.mjs', contents: result.outputFiles[0].text }],
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    bindings: { JWT_SECRET: jwtSecret, COOKIE_SECRET: cookieSecret, ENCRYPTION_KEY: encryptionKey },
  })
  try {
    const url = await mf.ready
    const db = await mf.getD1Database('DB')
    for (const resource of ['user', 'device', 'task']) {
      const setup = new URL(`../packages/api/resources/${resource}/src/__setup__/`, import.meta.url)
      for (const file of (await readdir(setup)).sort()) {
        const sql = translateDdlToSqlite(await readFile(new URL(file, setup), 'utf8'))
        await db.batch(
          sql
            .split(';')
            .filter((part) => part.trim())
            .map((part) => db.prepare(part)),
        )
      }
    }
    await db.prepare('CREATE TABLE hono_jobs (id TEXT PRIMARY KEY)').run()
    await check(url.origin, 'D1')
    const service = await mf.getWorker()
    const scheduled = await service.scheduled({ cron: '* * * * *' })
    assert.equal(scheduled.outcome, 'ok')
    assert.deepEqual(await (await fetch(url.origin + '/api/conformance/jobs')).json(), [
      { id: 'hono-cron' },
    ])
    log('PASS cloudflare-workers / D1: scheduled event persisted a job result')
  } finally {
    await mf.dispose()
  }
}

/** Starts a native process with an isolated database and runs the HTTP contract. */
async function local(connectionString) {
  const file = fileURLToPath(new URL('./hono-conformance/process.mjs', import.meta.url))
  const args =
    runtime === 'deno'
      ? ['run', '--allow-all', '--node-modules-dir=manual', file]
      : runtime === 'bun'
        ? ['run', file]
        : [file]
  const child = spawn(runtime, [...args, runtime, String(port)], {
    env: {
      PATH: process.env.PATH,
      DENO_DIR: process.env.DENO_DIR,
      ...(connectionString ? { HONO_CONFORMANCE_POSTGRES: connectionString } : {}),
      HONO_CONFORMANCE_JWT_SECRET: jwtSecret,
      HONO_CONFORMANCE_COOKIE_SECRET: cookieSecret,
      HONO_CONFORMANCE_ENCRYPTION_KEY: encryptionKey,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  const url = 'http://127.0.0.1:' + port
  try {
    const deadline = Date.now() + 180_000
    for (;;) {
      if (child.exitCode !== null)
        throw new Error(`The ${runtime} server exited before becoming ready.`)
      try {
        if ((await fetch(url + '/health')).ok) break
      } catch (_error) {
        // The listener has not opened yet.
      }
      if (Date.now() > deadline) throw new Error(`The ${runtime} server never became ready.`)
      await Promise.race([delay(150), exited])
    }
    await check(url, connectionString ? 'PostgreSQL' : 'SQLite')
  } finally {
    child.kill('SIGTERM')
    await exited
  }
}

if (runtime === 'cloudflare-workers') {
  await worker()
} else {
  await local()
  if (process.env.HONO_TEST_POSTGRES) {
    const url = new URL(process.env.HONO_TEST_POSTGRES)
    const admin = new pg.Client({ connectionString: url.href })
    const database = 'hono_' + randomUUID().replaceAll('-', '')
    await admin.connect()
    try {
      await admin.query(`CREATE DATABASE ${database}`)
      url.pathname = '/' + database
      await local(url.href)
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
      await admin.end()
    }
  }
}
