import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [entry, socketPath, name, image] = process.argv.slice(2)
assert.ok(/^rust-model-[a-f0-9]{32}-node$/.test(name))
const { CONTAINER_PREFIX, createProvider } = await import(pathToFileURL(entry))
const provider = createProvider({ socketPath, publicHost: '127.0.0.1', pollIntervalMs: 50 })
const id = `${CONTAINER_PREFIX}${name}`
const scaling = { minInstances: 1, maxInstances: 1, idleTimeoutSeconds: 0 }
const spec = {
  name,
  image,
  port: 8025,
  healthPath: '/livez',
  accelerator: { kind: 'cpu' },
  access: 'public',
  region: 'local',
  scaling,
}
assert.equal(await provider.get(id), null)
let report
try {
  const deployed = await provider.deploy(spec, { timeoutMs: 15_000 })
  assert.equal(deployed.id, id)
  assert.equal(deployed.name, name)
  assert.ok(deployed.url.startsWith('http://127.0.0.1:'))
  const listed = (await provider.list()).some((endpoint) => endpoint.id === id)
  const stopped = await provider.scale(id, { ...scaling, minInstances: 0 })
  const started = await provider.scale(id, scaling)
  report = {
    provider: provider.name,
    platformAuth: provider.capabilities.platformAuth,
    scaleToZero: provider.capabilities.scaleToZero,
    accelerator: deployed.accelerator,
    region: deployed.region,
    states: [deployed.status, stopped.status, started.status],
    listed,
    authHeadersEmpty: Object.keys(await provider.authHeaders(id)).length === 0,
  }
} finally {
  await provider.remove(id)
}
assert.equal(await provider.get(id), null)
process.stdout.write(JSON.stringify(report))
