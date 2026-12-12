import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { pathToFileURL } from 'node:url'

const { getProxyAgent, resetProxyAgents } = await import(pathToFileURL(process.argv[2]))
const sockets = []
const target = 'http://rust-sdk.example.test/rust-test'
const proxy = createServer((request, response) => {
  assert.equal(request.url, target)
  response.end('rust-ok')
})
proxy.on('connection', (socket) => sockets.push(socket))
proxy.listen(0, '127.0.0.1')
await once(proxy, 'listening')
process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.address().port}`

const request = (agent) =>
  new Promise((resolve, reject) => {
    get(target, { agent, signal: AbortSignal.timeout(3000) }, (response) => {
      response.setEncoding('utf8')
      let body = ''
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => resolve(body))
      response.on('error', reject)
    }).on('error', reject)
  })

let agent
try {
  agent = getProxyAgent(target)
  assert.equal(await request(agent), 'rust-ok')
  assert.equal(await request(agent), 'rust-ok')
  assert.equal(sockets.length, 1)

  const closed = once(sockets[0], 'close', { signal: AbortSignal.timeout(3000) })
  resetProxyAgents()
  await closed
  assert.equal(await request(agent), 'rust-ok')
  assert.equal(sockets.length, 2)
  assert.notEqual(getProxyAgent(target), agent)
} finally {
  agent?.destroy()
  resetProxyAgents()
  proxy.closeAllConnections()
  proxy.close()
}
