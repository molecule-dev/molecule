import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const token = 'rust-doppler-synthetic-token'
const key = 'RUST_DOPPLER_FIXTURE'
const oldValue = 'rust-synthetic-initial'
const replacement = 'rust-synthetic-replacement'
const actions = [
  ['GET', 200],
  ['POST', 503],
  ['POST', 403],
  ['GET', 503],
  ['GET', 200],
  ['POST', 204],
  ['GET', 200],
]

let value = oldValue
let requests = 0
let invalidRequest = false
const server = createServer(async (req, res) => {
  try {
    const [method, status] = actions[requests++]
    const url = new URL(req.url, 'http://127.0.0.1')
    assert.ok(req.headers.authorization === `Bearer ${token}`)
    assert.equal(req.method, method)
    if (method === 'GET') {
      assert.equal(url.pathname, '/v3/configs/config/secrets/download')
      assert.equal(url.searchParams.get('format'), 'json')
      assert.equal(url.searchParams.get('project'), 'rust-test-project')
      assert.equal(url.searchParams.get('config'), 'rust-test-config')
    } else {
      assert.equal(url.pathname, '/v3/configs/config/secrets')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), {
        project: 'rust-test-project',
        config: 'rust-test-config',
        secrets: { [key]: replacement },
      })
      if (status === 204) value = replacement
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(status === 200 ? JSON.stringify({ [key]: value }) : '')
  } catch {
    invalidRequest = true
    res.writeHead(400).end()
  }
})

const fetch = globalThis.fetch
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const stub = `http://127.0.0.1:${server.address().port}`
  globalThis.fetch = (target, options) => {
    const url = new URL(target)
    assert.equal(url.origin, 'https://api.doppler.com')
    return fetch(`${stub}${url.pathname}${url.search}`, options)
  }
  const { createDopplerProvider } = await import(pathToFileURL(process.argv[2]).href)
  const provider = createDopplerProvider({
    token,
    project: 'rust-test-project',
    config: 'rust-test-config',
    fallbackToEnv: true,
  })
  assert.ok((await provider.get(key)) === oldValue)
  await assert.rejects(provider.set(key, replacement), /503/)
  assert.ok((await provider.get(key)) === oldValue)
  assert.equal(requests, 2)
  await assert.rejects(provider.set(key, replacement), /403/)
  await assert.rejects(provider.get(key), /403/)
  assert.ok((await provider.get(key)) === oldValue)
  await provider.set(key, replacement)
  assert.ok((await provider.get(key)) === replacement)
  assert.equal(requests, actions.length)
  assert.equal(invalidRequest, false)
  process.stdout.write('Published Doppler write-cache and authorization contract passed\n')
} catch {
  process.stderr.write(`Published Doppler contract failed after ${requests} fixture requests\n`)
  process.exitCode = 1
} finally {
  globalThis.fetch = fetch
  server.closeAllConnections()
  if (server.listening) await new Promise((resolve) => server.close(resolve))
}
