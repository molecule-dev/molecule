import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, prefix, owner, stranger, nativeId, disposableId] = process.argv.slice(2)
const endpoint = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.ok(endpoint && new URL(endpoint).pathname.startsWith('/rust-'))
assert.match(prefix, /^rust-project-[a-z0-9]+$/u)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-postgresql')
const { routes, requestHandlerMap } = await load('api-resource-project')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint, max: 3 })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const user = request.get('x-rust-project-fixture-actor')
  if (user === owner || user === stranger) response.locals.session = { userId: user }
  next()
})
for (const { method, path, handler, middlewares } of routes) {
  const layers = middlewares.includes('authUser') ? [requestHandlerMap.authUser] : []
  app[method](path, ...layers, requestHandlerMap[handler])
}
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
async function call(method, path, user, body) {
  const response = await fetch(base + path, {
    method,
    headers: { 'x-rust-project-fixture-actor': user, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  return [response.status, response.status === 204 ? null : await response.json()]
}
try {
  const path = `/projects/${nativeId}`
  const [status, native] = await call('GET', path, owner)
  assert.equal(status, 200)
  assert.deepEqual(native.settings, { native: true })
  const [createStatus, created] = await call('POST', '/projects', owner, {
    name: prefix,
    projectType: 'api',
    packages: ['rust-beta'],
    framework: 'axum',
    productionRegion: 'rust-region',
  })
  if (createStatus !== 201) {
    process.stdout.write(JSON.stringify({ createStatus, errorKey: created.errorKey }))
  } else {
    const [patched, nativeUpdated] = await call('PATCH', path, owner, {
      settings: { published: 'rust-value' },
      envVars: { RUST_FIXTURE_SECOND: 'published' },
      templateSlug: 'rust-template',
      brandingSpec: {
        appName: 'Rust Fixture',
        brandColor: '#264784',
        appDescription: 'Rust fixture description',
        source: 'user',
      },
    })
    assert.equal(patched, 200)
    const denied = await call('GET', `/projects/${created.id}`, stranger)
    assert.equal(denied[0], 403)
    const [listStatus, list] = await call('GET', '/projects', stranger)
    assert.equal(listStatus, 200)
    assert.deepEqual(list, [])
    const [deleteStatus] = await call('DELETE', `/projects/${disposableId}`, owner)
    assert.equal(deleteStatus, 204)
    const deleted = await call('GET', `/projects/${disposableId}`, owner)
    const [ownerStatus, ownerProjects] = await call('GET', '/projects', owner)
    assert.equal(ownerStatus, 200)
    ownerProjects.sort((left, right) => left.slug.localeCompare(right.slug))
    process.stdout.write(
      JSON.stringify({
        createStatus,
        createdId: created.id,
        created,
        nativeUpdated,
        denied,
        deleted,
        ownerProjects,
      }),
    )
  }
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
