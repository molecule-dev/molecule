import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, root] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(module))
const checked = createProvider({ allowPrivateTargets: true, userAgent: 'rust-uptime-contract' })
const probe = (path, options) => checked.probe({ url: `${root}${path}`, ...options })
const observations = [
  await probe('/rust-ready', { expectText: 'Rust ready' }),
  await probe('/rust-ready', { expectText: 'Rust absent' }),
  await probe('/rust-ready', { method: 'HEAD' }),
  await probe('/rust-ready', { expectStatus: 201 }),
  await probe('/rust-unavailable'),
  await probe('/rust-unavailable', { expectStatus: 503 }),
  await probe('/rust-redirect', { expectText: 'Rust ready' }),
  await probe('/rust-head-redirect', { method: 'HEAD' }),
  await probe('/rust-hop/0'),
  await probe('/rust-large', { expectText: 'Rust past the cap' }),
  await createProvider().probe({ url: `${root}/rust-ready` }),
]
await assert.rejects(probe('/rust-ready', { method: 'HEAD', expectText: 'Rust' }))

for (const result of observations) {
  assert.ok(Number.isFinite(Date.parse(result.checkedAt)))
  delete result.checkedAt
  if (Object.hasOwn(result, 'latencyMs')) {
    assert.ok(result.latencyMs >= 0)
    delete result.latencyMs
  }
}
process.stdout.write(JSON.stringify(observations))
