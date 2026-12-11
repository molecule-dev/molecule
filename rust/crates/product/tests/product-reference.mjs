import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, operator, reader, seeded, prefix] = process.argv.slice(2)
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
const { routes, requestHandlerMap } = await load('api-resource-product')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint.href, max: 4 })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const userId = request.get('x-rust-product-actor')
  if (userId === operator || userId === reader) {
    response.locals.session = { userId, isAdmin: userId === operator }
  }
  next()
})
for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
const output = {}
let stage = 'initial'

async function check(label, expected, method, path, user, body) {
  stage = label
  const response = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rust-product-actor': user } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.status, expected)
  const data = response.status === 204 ? null : await response.json()
  output[label] = [response.status, data]
  return data
}

try {
  const root = '/products'
  const product = `${root}/${seeded}`
  const variants = `${product}/variants`
  const original = await check('initial', 200, 'GET', product)
  await check('initialVariants', 200, 'GET', variants)
  const input = {
    name: original.name,
    price: 1425,
    currency: 'EUR',
    inventory: 7,
    status: 'active',
  }
  await check('unauthorized', 401, 'POST', root, undefined, input)
  await check('forbidden', 403, 'POST', root, reader, input)
  await check('invalidPrice', 400, 'POST', root, operator, { ...input, price: -1 })
  await check('invalidUpdate', 500, 'PATCH', product, operator, { price: -1 })
  assert.equal((await check('priceAfterRejection', 200, 'GET', product)).price, original.price)
  await check('invalidVariant', 400, 'POST', variants, operator, { name: '' })
  await check('updated', 200, 'PATCH', product, operator, { price: 1699, inventory: 4 })
  const variant = await check('newVariant', 201, 'POST', variants, operator, {
    name: 'Rust published variant',
    price: 1599,
    inventory: 2,
  })
  const variantsAfter = await check('variants', 200, 'GET', variants)
  assert.equal(variantsAfter.length, 2)
  assert.equal(variantsAfter[1].id, variant.id)

  const created = await check('created', 201, 'POST', root, operator, {
    ...input,
    price: 1999,
    description: 'rust published catalog item',
  })
  assert.equal(created.slug, `${original.slug}-2`)
  const disposable = await check('disposable', 201, 'POST', root, operator, {
    ...input,
    name: `${prefix} Disposable`,
  })
  const toRemove = `${root}/${disposable.id}`
  await check('delete', 204, 'DELETE', toRemove, operator)
  output.removedId = disposable.id
  await check('removed', 404, 'GET', toRemove)
  await check('removedVariants', 404, 'GET', `${toRemove}/variants`)
  await check('repeatDelete', 404, 'DELETE', toRemove, operator)
  const listed = await check('list', 200, 'GET', `${root}?status=active&perPage=100`)
  assert.deepEqual(
    listed.data.filter((entry) => entry.slug.startsWith(prefix)).map((entry) => entry.id),
    [created.id, original.id],
  )
  process.stdout.write(JSON.stringify(output))
} catch {
  process.stderr.write(`rust-product-check-${stage}\n`)
  process.exitCode = 1
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
