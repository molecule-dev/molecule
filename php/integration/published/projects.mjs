import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
import { requestHandlerMap as handlers, routes } from '@molecule/api-resource-project'
import express from 'express'
import { once } from 'node:events'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
await pool.query(
  'CREATE TABLE projects(id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),userId TEXT,name TEXT NOT NULL,slug TEXT UNIQUE,projectType TEXT NOT NULL,framework TEXT,packages TEXT,templateSlug TEXT,brandingSpec TEXT,envVars TEXT,sandboxId TEXT,sandboxStatus TEXT,lastActiveAt TEXT,settings TEXT,createdAt TEXT DEFAULT CURRENT_TIMESTAMP,updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,productionRegion TEXT)',
)
const app = express()
app.use(express.json())
app.use((req, res, next) => {
  if (req.headers.user) res.locals.session = { userId: req.headers.user }
  next()
})
for (const r of routes)
  app[r.method](
    r.path,
    ...r.middlewares.filter((x) => x !== 'authenticate').map((k) => handlers[k]),
    handlers[r.handler],
  )
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const cases = []
try {
  const a = '11111111-1234-4234-8234-111111111111',
    b = '22222222-1234-4234-8234-222222222222'
  const http = async (method, path = '', body = undefined, user = a) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/projects' + path, {
      method,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(user ? { user } : {}) },
    })
    const result = response.status === 204 ? null : await response.json()
    cases.push({ method, path, body, user, status: response.status, result })
    return result
  }
  await http('GET', '', undefined, null)
  await http('POST', '', {})
  await http('POST', '', { name: 'a', projectType: 'invalid' })
  const body = {
    name: 'Táble ß',
    projectType: 'api',
    packages: ['one', 'two'],
    framework: 'laravel',
    productionRegion: 'iad',
  }
  const item = await http('POST', '', body)
  const path = '/' + item.id
  await http('GET', path)
  await http('GET', path, undefined, b)
  await http('PATCH', path, { name: 'forbidden' }, b)
  await http('DELETE', path, undefined, b)
  await http('GET', '', undefined, b)
  await http('PATCH', path, {
    name: 'Renamed',
    envVars: { MODE: 'demo' },
    settings: { a: 1, b: 2 },
    sandboxId: 'box',
    sandboxStatus: 'running',
    framework: null,
    templateSlug: 'intro',
    brandingSpec: { source: 'user' },
  })
  await http('PATCH', path, {
    settings: { b: 3 },
    envVars: { LANG: 'en' },
    projectType: 'app',
    packages: ['after'],
    userId: b,
    slug: 'ignored',
  })
  await http('GET')
  await http('POST', '', body, b)
  await http('DELETE', path)
  await http('GET', path)
  await http('GET')
  for (const projectType of ['app', 'static', 'full-stack', 'status-page', 'status-page-edge'])
    await http('POST', '', { name: projectType, projectType })
  console.log(JSON.stringify(cases))
} finally {
  server.close()
  await pool.end()
}
