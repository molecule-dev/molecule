import { readdir, readFile } from 'node:fs/promises'
import process from 'node:process'
import { URL } from 'node:url'

import { serve } from '@hono/node-server'

import { translateDdlToSqlite } from '@molecule/api-database-sqlite/utilities.js'

import { createConformanceApi } from './api.mjs'

const [runtime, port] = process.argv.slice(2)
const connectionString = process.env.HONO_CONFORMANCE_POSTGRES
const driver = connectionString
  ? await import('@molecule/api-database-postgresql')
  : await import('@molecule/api-database-sqlite')
const pool = driver.createPool(connectionString ? { connectionString } : { path: ':memory:' })
for (const resource of ['user', 'device', 'task']) {
  const setup = new URL(`../../packages/api/resources/${resource}/src/__setup__/`, import.meta.url)
  for (const file of (await readdir(setup)).sort()) {
    const sql = await readFile(new URL(file, setup), 'utf8')
    for (const statement of (connectionString ? sql : translateDdlToSqlite(sql)).split(';')) {
      if (statement.trim()) await pool.query(statement)
    }
  }
}

const app = await createConformanceApi({
  pool,
  store: driver.createStore(pool),
  jwtSecret: process.env.HONO_CONFORMANCE_JWT_SECRET,
  cookieSecret: process.env.HONO_CONFORMANCE_COOKIE_SECRET,
  encryptionKey: process.env.HONO_CONFORMANCE_ENCRYPTION_KEY,
})
const options = { hostname: '127.0.0.1', port: Number(port), fetch: app.fetch }
if (runtime === 'bun') {
  globalThis.Bun.serve(options)
} else if (runtime === 'deno') {
  globalThis.Deno.serve(options, app.fetch)
} else {
  serve(options)
}
