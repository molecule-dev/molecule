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
  warn: (m) => calls.push(m.replace(/127\.0\.0\.1:\d+/, '127.0.0.1')),
})
const server = http.createServer(async (req, res) => {
  assert.equal(req.method, 'POST')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  calls.push([req.headers['x-molecule-app-id'], await json(req)])
  res.writeHead(503)
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const event = {
    id: '123',
    type: 'sms',
    status: 'captured',
    timestamp: '2026-01-01',
    payload: { n: 2 },
  }
  await createHttpSink({ url: '' }).record(event)
  await createHttpSink({
    url: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture',
    appId: 'test',
  }).record(event)
} finally {
  server.close()
}
calls.push((await import('@molecule/api-secrets')).getSecretDefinition('MOLECULE_ACTIVITY_URL'))
console.log(JSON.stringify(calls))
