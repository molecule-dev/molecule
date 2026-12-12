import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, buyer, merchant, seeded, productId, variantId, missing] = process.argv.slice(2)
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
const { routes, requestHandlerMap, setOrderMerchantAuthorizer } = await load('api-resource-order')
const { default: express } = await import(pathToFileURL(join(modules, 'express', 'index.js')))
const pool = createPool({ connectionString: endpoint.href, max: 4 })
setPool(pool)
setStore(createStore(pool))
const app = express()
app.use(express.json())
app.use((request, response, next) => {
  const user = request.get('x-rust-order-actor')
  if (user === buyer || user === merchant) response.locals.session = { userId: user }
  next()
})
for (const route of routes) app[route.method](route.path, requestHandlerMap[route.handler])
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
const output = {}
let stage = 'initial'

async function check(label, status, method, path, user, body) {
  stage = label
  const response = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rust-order-actor': user } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.status, status)
  const data = await response.json()
  output[label] = [response.status, data]
  return data
}

try {
  const root = '/orders'
  const main = `${root}/${seeded}`
  const status = `${main}/status`
  const refund = `${main}/refund`
  await check('initial', 200, 'GET', main, buyer)
  await check('unauthorized', 401, 'GET', root)
  await check('foreignRead', 403, 'GET', main, merchant)
  await check('foreignHistory', 403, 'GET', `${main}/history`, merchant)
  await check('defaultMerchantDenied', 403, 'PUT', status, merchant, { status: 'confirmed' })
  setOrderMerchantAuthorizer((order, actor) => actor === merchant && actor !== order.userId)
  await check('buyerRefund', 403, 'POST', refund, buyer, { amount: 2.75 })
  await check('invalidStatus', 400, 'PUT', status, merchant, { status: 'rust-invalid' })
  await check('confirmed', 200, 'PUT', status, merchant, {
    status: 'confirmed',
    metadata: { source: 'rust-published' },
  })
  for (const next of ['processing', 'shipped', 'delivered']) {
    const updated = await check(next, 200, 'PUT', status, merchant, { status: next })
    assert.equal(updated.status, next)
  }
  await check('invalid-refund', 400, 'POST', refund, merchant, { amount: 0 })
  const refunded = await check('refund', 200, 'POST', refund, merchant, {
    amount: 2.75,
    reason: 'rust synthetic ledger refund',
  })
  assert.equal(refunded.amount, 2.75)
  await check('refundedOrder', 200, 'GET', main, buyer)
  const history = await check('history', 200, 'GET', `${main}/history`, buyer)
  assert.deepEqual(
    history.map((event) => event.status),
    ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'refunded'],
  )
  assert.deepEqual(history.at(-1).metadata, {
    amount: 2.75,
    reason: 'rust synthetic ledger refund',
  })
  await check('terminalTransition', 409, 'PUT', status, merchant, { status: 'shipped' })

  const created = await check('created', 201, 'POST', root, buyer, {
    items: [
      { productId, variantId, name: 'Rust published variant', price: 0, quantity: 1 },
      { productId, name: 'Rust published base', price: 0, quantity: 2 },
    ],
    shipping: 1.23,
    notes: 'rust Express fixture',
  })
  assert.deepEqual(
    created.items.map((line) => line.price),
    [15, 12],
  )
  assert.equal(created.total, 40.23)
  await check('cancelled', 200, 'POST', `${root}/${created.id}/cancel`, buyer, {
    reason: 'rust synthetic cancellation',
  })
  await check('unknownProduct', 400, 'POST', root, buyer, {
    items: [{ productId: missing, name: 'rust missing', price: 0, quantity: 1 }],
  })
  await check('list', 200, 'GET', `${root}?status=refunded&page=1&limit=1`, buyer)
  process.stdout.write(JSON.stringify(output))
} catch {
  process.stderr.write(`rust-order-check-${stage}\n`)
  process.exitCode = 1
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await pool.end()
}
