import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'

import { createProvider } from '@molecule/api-push-notifications-web-push'

const input = JSON.parse(readFileSync(0, 'utf8'))
const requests = []
const statuses = { '/rust-push/accepted': 201, '/rust-push/gone': 410, '/rust-push/redirect': 307 }
const server = createServer(
  {
    cert: readFileSync(new URL('cert.pem', import.meta.url)),
    key: readFileSync(new URL('key.pem', import.meta.url)),
  },
  async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push({
      path: request.url,
      ttl: request.headers.ttl,
      urgency: request.headers.urgency,
      topic: request.headers.topic,
      encoding: request.headers['content-encoding'],
      contentType: request.headers['content-type'],
      ciphertext: Buffer.concat(chunks).toString('base64url'),
    })
    response.statusCode = statuses[request.url] ?? 500
    if (response.statusCode === 307) response.setHeader('Location', '/rust-push/followed')
    if (response.statusCode === 201) response.setHeader('Location', '/rust-push/delivery')
    response.end(response.statusCode === 201 ? 'rust-accepted' : '')
  },
)
server.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  const origin = `https://127.0.0.1:${server.address().port}`
  const subscriptions = Object.keys(statuses).map((path) => ({
    endpoint: `${origin}${path}`,
    keys: input.subscriptionKeys,
  }))
  const provider = createProvider()
  provider.configure(input.vapid)
  assert.equal(provider.getPublicKey(), input.vapid.publicKey)
  const generated = provider.generateVapidKeys()
  assert.equal(Buffer.from(generated.publicKey, 'base64url').length, 65)
  assert.equal(Buffer.from(generated.privateKey, 'base64url').length, 32)
  const outcomes = await provider.sendMany(subscriptions, input.notification, input.options)
  const results = outcomes.map(({ result, error }, index) => {
    assert.equal(outcomes[index].subscription.endpoint, subscriptions[index].endpoint)
    return result
      ? { status: result.statusCode, location: result.headers.location, body: result.body }
      : { status: error.statusCode }
  })
  process.stdout.write(JSON.stringify({ requests, results }))
} finally {
  server.closeAllConnections()
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
}
