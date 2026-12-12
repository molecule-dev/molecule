import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, owner, reader, publicSpace, privateSpace, rootId, secretId] = process.argv.slice(2)
const endpoint = new URL(process.env.MOLECULE_TEST_POSTGRESQL_URL)
assert.ok(['postgres:', 'postgresql:'].includes(endpoint.protocol))
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname))
assert.match(endpoint.pathname, /^\/rust-[^/]+$/)
assert.ok(
  ![...endpoint.searchParams.keys()].some((name) =>
    ['host', 'hostaddr', 'port', 'database', 'dbname', 'service', 'servicefile'].includes(
      name.toLowerCase(),
    ),
  ),
)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setPool, setStore } = await load('api-database')
const { createPool, createStore } = await load('api-database-postgresql')
const { createWikiPageRouter } = await load('api-resource-wiki-page')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint.href, max: 4 })
setPool(pool)
setStore(createStore(pool))

const root = '/pages'
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const userId = { owner, reader }[request.get('x-rust-wiki-actor')]
  if (userId === owner || userId === reader) response.locals.session = { userId }
  next()
})
app.use(root, createWikiPageRouter())
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
const cases = []
let stage = 'setup'

async function check(label, status, method, path, actor, input, compare = true) {
  stage = label
  const response = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-rust-wiki-actor': actor },
    body: input == null ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.status, status)
  const body = status === 204 ? null : await response.json()
  if (compare) cases.push({ label, method, path, actor, input: input ?? null, status, body })
  return body
}

try {
  const list = `${root}?space_id=${publicSpace}`
  const parent = `${root}/${rootId}`
  await check('rust-root', 200, 'GET', parent, 'reader')
  await check('private-read', 404, 'GET', `${root}/${secretId}`, 'reader')
  await check('private-list', 404, 'GET', `${root}?space_id=${privateSpace}`, 'reader')
  await check('missing-space-query', 400, 'GET', root, 'owner')
  await check('invalid-space-query', 400, 'GET', `${root}?space_id=unknown`, 'owner')
  await check('repeated-space-query', 400, 'GET', `${list}&space_id=${publicSpace}`, 'owner')
  await check('missing-title', 400, 'POST', root, 'owner', { space_id: publicSpace })
  await check('multiple-invalid-fields', 400, 'POST', root, 'owner', {
    space_id: publicSpace,
    title: '',
    slug: 'UP!',
    position: 1.5,
  })
  const input = {
    space_id: publicSpace,
    parent_id: rootId,
    title: 'Rust published child',
    body: 'Rust wiki body',
    is_published: true,
    position: 1,
  }
  await check('anonymous-list', 401, 'GET', list, 'anonymous')
  await check('reader-create', 404, 'POST', root, 'reader', input)
  const created = await check('node-child', 201, 'POST', root, 'owner', input, false)
  const childPath = `${root}/${created.id}`
  assert.equal(created.slug, 'rust-published-child')
  assert.equal(created.body, input.body)
  const child = await check(
    'node-update',
    200,
    'PUT',
    childPath,
    'owner',
    { body: 'Rust edited by Express' },
    false,
  )
  assert.equal(child.id, created.id)
  await check('slug-read', 200, 'GET', `${root}/by-slug/${publicSpace}/${child.slug}`, 'reader')
  const trail = await check('breadcrumbs', 200, 'GET', `${childPath}/breadcrumbs`, 'reader')
  assert.deepEqual(
    trail.map(({ id }) => id),
    [rootId, child.id],
  )
  const listed = await check(
    'filtered',
    200,
    'GET',
    `${list}&parent_id=${rootId}&is_published=true`,
    'reader',
  )
  assert.deepEqual(listed, [child])
  await check('false-coercion', 200, 'GET', `${list}&is_published=false`, 'reader')
  await check('reader-update', 404, 'PUT', childPath, 'reader', { body: 'denied' })
  await check('reader-delete', 404, 'DELETE', childPath, 'reader')
  await check('slug-conflict', 409, 'POST', root, 'owner', input)
  await check('wrong-parent', 400, 'POST', root, 'owner', {
    ...input,
    title: 'Rust invalid parent',
    parent_id: secretId,
  })
  await check('cycle', 400, 'PUT', parent, 'owner', { parent_id: child.id })
  await check('shared-child', 200, 'GET', childPath, 'reader')
  const disposable = await check(
    'disposable',
    201,
    'POST',
    root,
    'owner',
    {
      space_id: publicSpace,
      title: 'Rust disposable',
    },
    false,
  )
  const descendant = await check(
    'descendant',
    201,
    'POST',
    root,
    'owner',
    {
      space_id: publicSpace,
      parent_id: disposable.id,
      title: 'Rust descendant',
    },
    false,
  )
  await check('node-delete', 204, 'DELETE', `${root}/${disposable.id}`, 'owner', null, false)
  await check('removed', 404, 'GET', `${root}/${descendant.id}`, 'owner')
  process.stdout.write(JSON.stringify({ childId: child.id, cases }))
} catch {
  process.stderr.write(`rust-wiki-check-${stage}\n`)
  process.exitCode = 1
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
