import http from 'node:http'
import { once } from 'node:events'
import { json } from 'node:stream/consumers'
import { setLevel, setLogger } from '@molecule/api-logger'
import { createHttpSink } from '@molecule/api-activity-http'
import assert from 'node:assert/strict'
const calls = []
setLevel('debug')
setLogger({
  debug: (m) => calls.push(m),
  warn: (m, err) =>
    calls.push(
      err === undefined
        ? m.replace(/127\.0\.0\.1:\d+/, '127.0.0.1')
        : [m, err instanceof Error ? 'error' : String(err)],
    ),
})
let statusCode = 503
const server = http.createServer(async (req, res) => {
  assert.equal(req.method, 'POST')
  assert.equal(req.headers['content-type'], 'application/json')
  calls.push([
    req.headers.authorization ?? null,
    req.headers['x-molecule-app-id'] ?? null,
    await json(req),
  ])
  res.writeHead(statusCode)
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const baseUrl = 'http://127.0.0.1:' + server.address().port
try {
  const event = {
    id: '123',
    type: 'sms',
    status: 'captured',
    timestamp: '2026-01-01',
    payload: { n: 2 },
  }
  // 1. Explicit url: '' suppresses env URL
  process.env.MOLECULE_ACTIVITY_URL = baseUrl
  process.env.MOLECULE_VAULT_TOKEN = 'env-token'
  process.env.MOLECULE_APP_ID = 'env-app'
  await createHttpSink({ url: '' }).record(event)
  // 2. Options override env (503 failure logs warn)
  statusCode = 503
  await createHttpSink({
    url: baseUrl,
    token: 'fixture',
    appId: 'test',
  }).record(event)
  // 3. 2xx success logs no warn; explicit empty token/appId omit headers
  statusCode = 200
  await createHttpSink({ url: baseUrl, token: '', appId: '' }).record(event)
  // 4. Env fallback when options omitted
  await createHttpSink().record(event)
  // 5. Env fallback with missing token/appId omits headers
  delete process.env.MOLECULE_VAULT_TOKEN
  delete process.env.MOLECULE_APP_ID
  await createHttpSink().record(event)
  // 6. Transport failure logs warn and never throws
  const closedServer = http.createServer()
  closedServer.listen(0, '127.0.0.1')
  await once(closedServer, 'listening')
  const deadPort = closedServer.address().port
  closedServer.close()
  await createHttpSink({ url: 'http://127.0.0.1:' + deadPort }).record(event)
} finally {
  delete process.env.MOLECULE_ACTIVITY_URL
  delete process.env.MOLECULE_VAULT_TOKEN
  delete process.env.MOLECULE_APP_ID
  server.close()
}
calls.push((await import('@molecule/api-secrets')).getSecretDefinition('MOLECULE_ACTIVITY_URL'))
console.log(JSON.stringify(calls))
