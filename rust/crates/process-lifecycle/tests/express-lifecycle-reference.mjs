import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const entry = pathToFileURL(process.argv[2])
const { createProcessLifecycleProvider, createLifecycleMiddleware, mountLifecycleRoutes } =
  await import(entry)
const express = createRequire(entry)('express')
const lifecycle = createProcessLifecycleProvider()
const app = express()
let handoffs = 0
app.use(createLifecycleMiddleware(lifecycle))
mountLifecycleRoutes(app, lifecycle, {
  drainingResponseHeaders(request) {
    handoffs++
    return request.get('x-rust-region') === 'rust-staging'
      ? { 'x-rust-handoff': 'rust-staging' }
      : undefined
  },
})
app.get('/api/rust-action', (_request, response) => response.json({ action: 'rust-accepted' }))
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')

async function probe(path, region) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: region ? { 'x-rust-region': 'rust-staging' } : {},
    signal: AbortSignal.timeout(3000),
  })
  const body = await response.json()
  if (path === '/health/live') {
    assert.equal(typeof body.uptimeMs, 'number')
    delete body.uptimeMs
  }
  return {
    status: response.status,
    body,
    cache: response.headers.get('cache-control'),
    closes: response.headers.get('connection') === 'close',
    handoff: response.headers.get('x-rust-handoff'),
  }
}

try {
  const boot = await probe('/health/ready', true)
  lifecycle.markReady()
  await lifecycle.runWarmup()
  const first = await probe('/health/ready', true)
  const ready = await probe('/health/ready', true)
  lifecycle.startDraining('rust-fixture')
  const draining = await probe('/health/ready', true)
  const ordinary = await probe('/health/ready', false)
  const live = await probe('/health/live', true)
  const action = await probe('/api/rust-action', true)
  process.stdout.write(
    JSON.stringify({ boot, first, ready, draining, ordinary, live, action, handoffs }),
  )
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
