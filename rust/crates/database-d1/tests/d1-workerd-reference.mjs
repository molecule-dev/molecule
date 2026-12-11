import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const [modules, owner] = process.argv.slice(2)
const require = createRequire(join(modules, 'rust-d1-fixture.cjs'))
const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createDatabasePool, createProvider } = await load('api-database-d1')
const { createProvider: createNotifications } = await load('api-notification-center-database')

const runtime = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: '2025-08-01',
    host: '127.0.0.1',
    port: 0,
    d1Databases: { DB: 'rust-workerd-d1-fixture' },
    script: `export default {
    async fetch(request, { DB }) {
      const url = new URL(request.url)
      if (request.method !== 'POST' || url.pathname !== '/client/v4/accounts/rust-fixture/d1/database/rust-workerd-d1-fixture/query' ||
          request.headers.get('authorization') !== 'Bearer rust-d1-workerd-fixture') {
        return new Response(null, { status: 404 })
      }
      const { sql, params } = await request.json()
      try {
        const response = await DB.prepare(sql).bind(...params).all()
        return Response.json({ success: true, result: [response] })
      } catch (error) {
        return Response.json({ success: false, errors: [{ code: 7500, message: error.message }] })
      }
    }
  }`,
  }),
)

try {
  const address = await runtime.ready
  assert.equal(address.hostname, '127.0.0.1')
  const database = await runtime.getD1Database('DB')
  const pool = createDatabasePool({ database })
  assert.equal(pool.transaction, undefined)
  setPool(pool)
  setStore(createProvider({ database }))
  await pool.query('CREATE TABLE rust_notes (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
  const first = await pool.query('INSERT INTO rust_notes VALUES ($2,$1) RETURNING id,title', [
    'rust-node-title',
    'rust-node-note',
  ])
  assert.deepEqual(first, {
    rows: [{ id: 'rust-node-note', title: 'rust-node-title' }],
    rowCount: 1,
  })
  process.stdout.write(`${address.origin}/client/v4\n`)
  await text(process.stdin)

  const records = await pool.query('SELECT id,title FROM rust_notes ORDER BY id')
  assert.deepEqual(records.rows, [
    { id: 'rust-native-note', title: 'rust-native-title' },
    { id: 'rust-node-note', title: 'rust-node-title' },
  ])
  const provider = createNotifications()
  const native = await provider.getAll(owner)
  assert.equal(native.total, 1)
  assert.equal(native.items[0].title, 'rust-native')
  const draft = (title) => ({ type: 'rust-bulk', title, body: 'rust-fixture' })
  await assert.rejects(
    provider.sendBulk(
      ['rust-first', 'rust-denied', 'rust-last'].map((title) => ({
        userId: owner,
        notification: draft(title),
      })),
    ),
  )
  assert.equal(await provider.getUnreadCount(owner), 2)
  const remaining = await provider.getAll(owner)
  assert.deepEqual(remaining.items.map(({ title }) => title).sort(), ['rust-first', 'rust-native'])
  await assert.rejects(
    database.batch([
      database.prepare("INSERT INTO rust_notes VALUES ('rust-batch','rust-batch')"),
      database.prepare("INSERT INTO rust_notes VALUES ('rust-node-note','rust-duplicate')"),
    ]),
  )
  assert.equal((await pool.query("SELECT id FROM rust_notes WHERE id = 'rust-batch'")).rowCount, 0)
} finally {
  await runtime.dispose()
}
