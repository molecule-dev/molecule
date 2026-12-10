import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const entry = pathToFileURL(process.argv[2])
const { createFirmwareRouter } = await import(entry)
const express = createRequire(entry)('express')
const fixture = 'rust-firmware-http-fixture'
const device = '3ad2c7e7-b75e-48a7-8de1-b79db4c978b0'
const another = 'd2bb4a76-6e64-4526-8130-773a03378760'
const owner = '2cca2f81-54f8-4b05-9f1f-885b32492898'
const rollout = '8bc727f6-9d5e-4aad-934a-d06385bdf5c9'
const app = express()
app.use(express.json())
app.use(
  '/firmware',
  createFirmwareRouter({
    requireDeviceToken(request, response, next) {
      if (request.get('authorization') !== `Bearer ${fixture}`) {
        response.status(401).json({ error: 'Invalid device token.' })
        return
      }
      response.locals.deviceAuth = { deviceId: device, ownerId: owner }
      next()
    },
  }),
)
const server = app.listen(0, '127.0.0.1')
try {
  await once(server, 'listening')
  const root = `http://127.0.0.1:${server.address().port}/firmware/rollouts/${rollout}/devices`
  for (const [id, authenticated, status, expected] of [
    [device, false, 'completed', 401],
    [another, true, 'completed', 403],
    [device, true, 'rust-invalid-state', 400],
  ]) {
    const headers = new Headers({ 'content-type': 'application/json' })
    if (authenticated) headers.set('authorization', `Bearer ${fixture}`)
    const response = await fetch(`${root}/${id}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ status }),
      signal: AbortSignal.timeout(3_000),
    })
    assert.equal(response.status, expected)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(typeof (await response.json()).error, 'string')
  }
} finally {
  server.close()
}
