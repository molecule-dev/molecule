import assert from 'node:assert/strict'
import { log } from 'node:console'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import process from 'node:process'
import { URL } from 'node:url'

import pg from 'pg'

import { mountDefaultRoutes, setupDefaultBonds } from '@molecule/api-bonds-default-nestjs'
import {
  createPool as createSqlitePool,
  createStore as createSqliteStore,
} from '@molecule/api-database-sqlite'
import { translateDdlToSqlite } from '@molecule/api-database-sqlite/utilities.js'
import { createProvider as createEncryption } from '@molecule/api-encryption-webcrypto'
import { resetRegistrationsForTests } from '@molecule/api-process-lifecycle'
import { mountTaskRoutes } from '@molecule/api-resource-task/mount.js'
import {
  createResourceRouter,
  createServer,
  MoleculeBondService,
} from '@molecule/api-server-default-nestjs'
import { createJWTAuthClient } from '@molecule/app-auth'
import { createFetchClient } from '@molecule/app-http'

const jwtSecret = randomBytes(32).toString('hex')
const cookieSecret = randomBytes(32).toString('hex')
const encryptionKey = randomBytes(32).toString('hex')

/** Loads SQLite or PostgreSQL DDL for user, device, and task resources. */
async function setupSchema(pool, isPostgres) {
  for (const resource of ['user', 'device', 'task']) {
    const setupDir = new URL(
      `../packages/api/resources/${resource}/src/__setup__/`,
      import.meta.url,
    )
    for (const file of (await readdir(setupDir)).sort()) {
      if (!file.endsWith('.sql')) continue
      const sql = await readFile(new URL(file, setupDir), 'utf8')
      for (const statement of (isPostgres ? sql : translateDdlToSqlite(sql)).split(';')) {
        if (statement.trim()) await pool.query(statement)
      }
    }
  }
}

/** Runs the full Molecule HTTP conformance contract against a live NestJS server. */
async function runConformance(database, pool, store) {
  const encryption = createEncryption({ key: encryptionKey })
  const app = await createServer({
    setup: () =>
      setupDefaultBonds({
        pool,
        store,
        env: {
          JWT_HMAC_SECRET: jwtSecret,
          SESSION_SECRET: cookieSecret,
          NODE_ENV: 'test',
          APP_ORIGIN: 'https://app.example.test',
        },
      }),
    mount(router) {
      mountDefaultRoutes(router)
      const tasks = createResourceRouter()
      mountTaskRoutes(tasks)
      router.route('/tasks', tasks)
      router.get('/conformance/signed-cookie', (_req, res) => {
        res.cookie('nestjs-proof', 'molecule', { signed: true, httpOnly: true, sameSite: 'lax' })
        res.status(204).end()
      })
      router.get('/conformance/read-signed-cookie', (req, res) => res.json(req.signedCookies))
      router.get('/conformance/unauthorized', (_req, _res, next) => next('Unauthorized.'))
      router.get('/conformance/error', (_req, _res, next) => next(new Error('Internal detail')))
      router.get('/conformance/crypto', async (_req, res) => {
        const sealed = await encryption.encrypt('molecule', 'nestjs')
        res.json({ value: await encryption.decrypt(sealed, 'nestjs') })
      })
      router.get('/conformance/binding', async (_req, res) => {
        const data = await pool.query(
          "SELECT $2 AS right_value, '$3' AS marker, $1 AS left_value",
          ['left', 'right'],
        )
        res.json(data.rows[0])
      })
    },
  })

  assert.equal(app.get(MoleculeBondService).isBonded('device'), true)

  await app.listen(0, '127.0.0.1')
  const address = app.getHttpServer().address()
  const port = typeof address === 'object' && address ? address.port : 0
  const url = `http://127.0.0.1:${port}`
  const api = `${url}/api`
  const headers = { origin: 'https://app.example.test' }

  try {
    const health = await fetch(`${url}/health`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).status, 'ok')
    assert.equal(health.headers.get('x-frame-options'), 'DENY')

    const live = await fetch(`${url}/health/live`)
    assert.equal(live.status, 200)
    assert.equal((await live.json()).status, 'live')

    const ready = await fetch(`${url}/health/ready`)
    assert.equal(ready.status, 200)
    assert.equal((await ready.json()).status, 'ready')

    const preflight = await fetch(`${api}/users`, {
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
    assert.equal(
      preflight.headers.get('access-control-allow-headers'),
      'authorization,content-type',
    )

    const denied = await fetch(`${api}/users`, {
      method: 'OPTIONS',
      headers: { origin: 'https://other.example.test', 'access-control-request-method': 'POST' },
    })
    assert.equal(denied.headers.get('access-control-allow-origin'), null)

    const signed = await fetch(`${api}/conformance/signed-cookie`)
    const cookie = signed.headers.getSetCookie()[0].split(';')[0]
    const mac = createHmac('sha256', cookieSecret).update('molecule').digest('base64').slice(0, -1)
    assert.equal(cookie, `nestjs-proof=${encodeURIComponent(`s:molecule.${mac}`)}`)

    const parsed = await fetch(`${api}/conformance/read-signed-cookie`, { headers: { cookie } })
    assert.deepEqual(await parsed.json(), { 'nestjs-proof': 'molecule' })

    const invalid = await fetch(`${api}/conformance/read-signed-cookie`, {
      headers: { cookie: `${cookie}a` },
    })
    assert.deepEqual(await invalid.json(), { 'nestjs-proof': false })

    const unauthorized = await fetch(`${api}/conformance/unauthorized`)
    assert.equal(unauthorized.status, 401)
    assert.equal(await unauthorized.text(), 'Unauthorized.')

    const serverError = await fetch(`${api}/conformance/error`)
    assert.equal(serverError.status, 500)
    assert.equal(await serverError.text(), '{"error":"Internal Server Error"}')

    const proof = await fetch(`${api}/conformance/crypto`)
    assert.deepEqual(await proof.json(), { value: 'molecule' })

    const binding = await fetch(`${api}/conformance/binding`)
    assert.deepEqual(await binding.json(), {
      left_value: 'left',
      marker: '$3',
      right_value: 'right',
    })

    const auth = createJWTAuthClient({
      baseURL: api,
      storage: 'memory',
      autoRefresh: false,
      loginEndpoint: '/users/log-in',
      registerEndpoint: '/users',
      profileEndpoint: (user) => `/users/${user.id}`,
    })
    const slug = `nestjs-${randomUUID().slice(0, 8)}`
    const credentials = { email: `${slug}@example.test`, password: randomBytes(18).toString('hex') }
    try {
      await auth.register({ ...credentials, username: slug })
      const login = await auth.login(credentials)
      assert.equal(login.user.email, credentials.email)
      const user = login.user
      const token = auth.getAccessToken()
      assert.ok(token)
      const bearer = { authorization: `Bearer ${token}` }
      const client = createFetchClient({ baseURL: api })
      assert.equal((await client.get('/users/me', { headers: bearer })).data.props.id, user.id)
      assert.equal((await auth.updateProfile({ name: 'NestJS updated' })).name, 'NestJS updated')
      assert.ok((await client.get('/devices', { headers: bearer })).data)

      const session = await fetch(`${api}/users/me`, { headers: { cookie: `token=${token}` } })
      assert.equal(session.status, 200)
      assert.equal((await session.json()).accessToken, undefined)

      const task = await client.post('/tasks', { title: slug }, { headers: bearer })
      assert.equal(task.status, 201)
      const taskPath = `/tasks/${task.data.id}`
      assert.equal((await client.get(taskPath, { headers: bearer })).data.title, slug)
      const renamed = `${slug}-updated`
      assert.equal(
        (await client.put(taskPath, { title: renamed }, { headers: bearer })).data.title,
        renamed,
      )
      assert.equal((await client.delete(taskPath, { headers: bearer })).status, 204)

      await auth.logout()
      assert.equal((await fetch(`${api}/users/me`, { headers: bearer })).status, 401)

      await auth.login(credentials)
      bearer.authorization = `Bearer ${auth.getAccessToken()}`
      const deletion = await fetch(`${api}/users/${user.id}`, { method: 'DELETE', headers: bearer })
      assert.ok(deletion.ok)
      assert.equal((await fetch(`${api}/users/me`, { headers: bearer })).status, 401)
    } finally {
      auth.destroy()
    }
    log(
      `PASS nestjs / ${database}: auth, sessions, CRUD, CORS, signed cookies, errors, health, DI, crypto, and SQL`,
    )
  } finally {
    await app.close()
  }
}

const sqlitePool = createSqlitePool({ path: ':memory:' })
try {
  await setupSchema(sqlitePool, false)
  await runConformance('SQLite', sqlitePool, createSqliteStore(sqlitePool))
} finally {
  await sqlitePool.end()
}

if (process.env.NESTJS_TEST_POSTGRES) {
  resetRegistrationsForTests()
  const url = new URL(process.env.NESTJS_TEST_POSTGRES)
  const admin = new pg.Client({ connectionString: url.href })
  const database = `nestjs_${randomUUID().replaceAll('-', '')}`
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE ${database}`)
    url.pathname = `/${database}`
    process.env.DATABASE_URL = url.href
    const { createPool: createPgPool, createStore: createPgStore } =
      await import('@molecule/api-database-postgresql')
    const pgPool = createPgPool({ connectionString: url.href })
    try {
      await setupSchema(pgPool, true)
      await runConformance('PostgreSQL', pgPool, createPgStore(pgPool))
    } finally {
      await pgPool.end()
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    await admin.end()
  }
}
