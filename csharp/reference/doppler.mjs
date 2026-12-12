import assert from 'node:assert/strict'
import { bond } from '@molecule/api-bond'
import { createDopplerProvider } from '@molecule/api-secrets-doppler'
const values = [],
  requests = []
bond('logger', { error: () => {}, warn: () => {} })
let status = 200
let body = { CS_DOPPLER_SAMPLE: 'initial', CS_DOPPLER_OTHER: 'second' }
globalThis.fetch = async (url, options) => {
  assert.equal(options.redirect, 'error')
  assert.equal(options.headers.Authorization, 'Bearer fixture')
  requests.push([options.method ?? 'GET', url, options.body ? JSON.parse(options.body) : null])
  return Response.json(body, { status })
}
const key = 'CS_DOPPLER_SAMPLE'
process.env[key] = 'fallback'
const options = { project: 'local', config: 'test', token: 'fixture' }
const provider = createDopplerProvider(options)
values.push(
  provider.name,
  await provider.get(key),
  await provider.getMany([key, 'CS_DOPPLER_OTHER']),
)
await provider.set(key, 'change')
body = { [key]: 'updated' }
values.push(await provider.get(key))
await provider.delete(key)
body = { [key]: 'after' }
await provider.syncToEnv([key])
values.push(process.env[key])
status = 403
values.push(await provider.isAvailable())
for (const code of [503, 401, 503]) {
  status = code
  await assert.rejects(provider.get(key), (e) => {
    values.push(e.message)
    return true
  })
}
status = 200
values.push(await provider.isAvailable())
status = 502
values.push(await createDopplerProvider({ ...options, fallbackToEnv: true }).get(key))
const strict = createDopplerProvider({ ...options, fallbackToEnv: false })
await assert.rejects(strict.get(key), (e) => {
  values.push(e.message)
  return true
})
status = 200
body = { bad: 1 }
await assert.rejects(strict.get(key), (e) => {
  values.push(e.message)
  return true
})
console.log(JSON.stringify({ values, requests }))
