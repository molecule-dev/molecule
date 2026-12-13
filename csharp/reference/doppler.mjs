import assert from 'node:assert/strict'
import { bond, unbond } from '@molecule/api-bond'
import {
  createDopplerProvider,
  secretsDopplerSecretDefinitions,
} from '@molecule/api-secrets-doppler'

const values = [],
  requests = [],
  warnings = [],
  tracked = []

bond('logger', {
  error: () => {},
  warn: (...args) => warnings.push(args.map(String).join(' ')),
})
bond('analytics', {
  identify: async () => {},
  track: async (e) => tracked.push(e),
  page: async () => {},
})

let status = 200
let body = { CS_DOPPLER_SAMPLE: 'initial', CS_DOPPLER_OTHER: 'second' }
let customFetch = null
globalThis.fetch = async (url, options) => {
  if (customFetch) return customFetch(url, options)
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

// Extended Doppler scenarios
const coreRequests = [...requests]
const captureErr = async (fn) => {
  try {
    await fn()
    return null
  } catch (e) {
    return e.message
  }
}

delete process.env.DOPPLER_TOKEN
process.env[key] = 'env-val'
const noTokFallback = await createDopplerProvider({ fallbackToEnv: true }).get(key)
const noTokStrictErr = await captureErr(() =>
  createDopplerProvider({ fallbackToEnv: false }).get(key),
)

// getMany fallback vs strict
status = 502
const getManyFallback = await createDopplerProvider({ ...options, fallbackToEnv: true }).getMany([
  key,
  'MISSING_KEY_XYZ',
])
const getManyStrictErr = await captureErr(() =>
  createDopplerProvider({ ...options, fallbackToEnv: false }).getMany([key]),
)

// Network failure -> "Doppler network request failed."
customFetch = async () => {
  throw new TypeError('connect ECONNREFUSED')
}
const networkErr = await captureErr(() =>
  createDopplerProvider({ ...options, fallbackToEnv: false }).get(key),
)

// syncToEnv swallows error and warns
warnings.length = 0
await createDopplerProvider({ ...options, fallbackToEnv: false }).syncToEnv([key])
const syncWarnCount = warnings.length

// Concurrent read + 401 denial race
let releaseRead
let callIndex = 0
customFetch = async () => {
  callIndex++
  if (callIndex === 1) {
    await new Promise((r) => {
      releaseRead = r
    })
    return Response.json({ [key]: 'stale-ok' }, { status: 200 })
  }
  return Response.json({}, { status: 401 })
}
const raceProvider = createDopplerProvider({ ...options, fallbackToEnv: true })
const inFlight = raceProvider.get(key)
await new Promise((r) => setTimeout(r, 10))
const denialErr = await captureErr(() => raceProvider.get(key))
releaseRead()
const raceErr = await captureErr(() => inFlight)

// DOPPLER_FALLBACK_TO_ENV env parsing
customFetch = async () => Response.json({}, { status: 502 })
const fallbackEnvResults = {}
for (const raw of ['0', 'no', 'off', 'FALSE', 'true']) {
  process.env.DOPPLER_FALLBACK_TO_ENV = raw
  const p = createDopplerProvider({ token: 'fixture' })
  try {
    fallbackEnvResults[raw] = await p.get(key)
  } catch (e) {
    fallbackEnvResults[raw] = 'ERR:' + e.message
  }
}
delete process.env.DOPPLER_FALLBACK_TO_ENV
customFetch = null

unbond('analytics')

console.log(
  JSON.stringify({
    values,
    requests: coreRequests,
    extended: {
      noTokFallback,
      noTokStrictErr,
      getManyFallback,
      getManyStrictErr,
      networkErr,
      syncWarnCount,
      denialErr,
      raceErr,
      fallbackEnvResults,
      trackedCount: tracked.length,
      trackedSample: tracked.map((e) => ({
        name: e.name,
        bond: e.properties.bond,
        operation: e.properties.operation,
        message: e.properties.message,
        hasDetail: 'detail' in e.properties,
      })),
      secrets: secretsDopplerSecretDefinitions,
    },
  }),
)
