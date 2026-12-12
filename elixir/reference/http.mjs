import http from 'node:http'
import * as p from '@molecule/api-http'
import { provider as fetchClient } from '@molecule/api-http-fetch'
import { createClient } from '@molecule/api-http-axios'
import { createHttpSink } from '@molecule/api-activity-http'
import { bond } from '@molecule/api-bond'
import assert from 'node:assert/strict'
const events = [],
  logs = []
bond('logger', { debug: (m) => logs.push(['debug', m]), warn: (m) => logs.push(['warn', m]) })
const server = http.createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  const body = Buffer.concat(parts).toString()
  const row = {
    method: req.method,
    url: req.url,
    type: req.headers['content-type'],
    flag: req.headers['x-flag'],
    body,
  }
  res.sendDate = false
  res.setHeader('connection', 'close')
  res.setHeader('x-test', 'ok')
  if (req.url.startsWith('/activity'))
    events.push({
      body: JSON.parse(body),
      app: req.headers['x-molecule-app-id'],
      auth: req.headers.authorization,
      type: row.type,
      method: row.method,
    })
  if (req.url === '/events') return res.end(JSON.stringify(events.splice(0)))
  if (req.url === '/slow') return setTimeout(() => res.end('{}'), 100)
  if (req.url === '/plain') return res.end('hello')
  if (req.url === '/empty') return res.writeHead(204).end()
  if (req.url === '/move') return res.writeHead(302, { location: '/echo' }).end('{}')
  if (req.url.endsWith('/error')) return res.writeHead(409).end('{"error":"conflict"}')
  res.end(JSON.stringify(row))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const baseURL = 'http://127.0.0.1:' + server.address().port
const out = { baseURL, logs }
assert(!p.hasClient())
for (const [kind, client] of [
  ['default', null],
  ['fetch', fetchClient],
  ['axios', createClient()],
]) {
  if (client) {
    p.setClient(client)
    assert.equal(p.getClient(), client)
    assert(p.hasClient())
  }
  const result = []
  const cases = [
    ['get', '/echo?one=1', { params: { q: 'a b+*~' }, headers: { 'X-Flag': 'flag' } }],
    ['post', '/echo', { body: { id: 5 } }],
    ['patch', '/echo', { body: 'raw', headers: { 'cOntent-type': 'custom' } }],
    ['put', '/echo', { body: [1, 2] }],
    ['delete', '/echo', { body: { id: 2 } }],
    ['get', '/empty', {}],
    ['get', '/plain', { responseType: 'text' }],
    ['get', '/move', {}],
    ['get', '/move', { redirect: 'manual' }],
    ['post', '/error', { headers: { authorization: 'fixture' }, body: { id: 1 } }],
    ['get', '/slow', { timeout: 10 }],
  ]
  for (const [op, path, opts] of cases) {
    const options = { baseURL, ...opts }
    const { body, ...rest } = options
    let value
    try {
      value = await (op === 'delete'
        ? p.del(path, options)
        : op === 'get'
          ? p.get(path, options)
          : p[op](path, body, rest))
    } catch (e) {
      value = {
        message: e.message,
        response: e.response,
        request: e.request,
        code: e.code,
        isAborted: e.isAborted,
        isTimeout: e.isTimeout,
      }
    }
    result.push([op, path, opts, value])
  }
  out[kind] = result
  const controller = new AbortController()
  controller.abort()
  try {
    await p.get(baseURL + '/slow', { signal: controller.signal })
  } catch (e) {
    out[kind + 'Abort'] = [e.message, e.code, e.isAborted ?? null]
  }

  if (kind === 'axios') {
    const child = client.create({ baseURL })
    const remove = child.addRequestInterceptor((o) => ({ ...o, headers: { 'x-flag': 'first' } }))
    child.addResponseInterceptor((r) => ({ ...r, marker: 1 }))
    child.addErrorInterceptor((e) => {
      e.message = 'logged'
      return e
    })
    out.before = await child.get('/echo')
    remove()
    out.after = await child.get('/echo')
    try {
      await child.get('/error')
    } catch (e) {
      out.error = e.message
    }
  }
}
for (const path of ['', '/activity', '/activity/error'])
  await createHttpSink({ url: path ? baseURL + path : '', token: 'local', appId: 'test' }).record({
    type: 'email',
  })
out.events = events.splice(0)
console.log(JSON.stringify(out))
process.stdin.once('data', () => process.exit())
process.stdin.once('end', () => process.exit())
