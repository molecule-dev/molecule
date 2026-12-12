import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import * as db from '@molecule/api-database'
import * as pg from '@molecule/api-database-postgresql'
export async function replay(router, sql, scenario) {
  const pool = pg.createPool({
    connectionString: process.env.MOLECULE_TEST_POSTGRESQL_URL,
    ssl: false,
  })
  const connection = await pool.connect()
  db.setPool(connection)
  db.setStore(pg.createStore(connection))
  const users = { owner: randomUUID(), other: randomUUID() }
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const id = users[req.get('actor')]
    if (id) res.locals.session = { userId: id }
    next()
  })
  app.use(router)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await db.query('SET search_path TO pg_temp')
    for (const query of sql) await db.query(query)
    const events = []
    async function call(method, path, body = {}, actor = 'owner') {
      const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method,
        headers: { 'content-type': 'application/json', actor },
        body: method === 'GET' ? undefined : JSON.stringify(body),
      })
      if (response.status >= 500) throw Error('Unhandled error for ' + path)
      const data = response.status === 204 ? null : await response.json()
      events.push({ method, path, actor, body, data, status: response.status })
      return data
    }
    const extra = await scenario(call, users, db)
    console.log(JSON.stringify({ users, events, extra }))
  } finally {
    server.close()
    connection.release()
    await pool.end()
  }
}
