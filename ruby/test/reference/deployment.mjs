import { assertDeployable } from '@molecule/api-model-hosting'
const scaling = { minInstances: 0, maxInstances: 3, idleTimeoutSeconds: 60 }
const base = {
  name: 'live-1',
  image: 'demo',
  port: 8080,
  healthPath: '/health',
  scaling,
  accelerator: { kind: 'cpu' },
  access: 'private',
}
const defaults = {
  scaleToZero: true,
  idleTimeoutRange: [5, 300],
  accelerators: ['cpu', 'gpu'],
  platformAuth: true,
}
const cases = []
function check(changes = {}, features = {}) {
  const spec = { ...base, ...changes }
  const capabilities = { ...defaults, ...features }
  let error = null
  try {
    assertDeployable(spec, capabilities, 'local')
  } catch (e) {
    error = e.message
  }
  cases.push([spec, capabilities, error])
}
check()
for (const name of ['x', '-api', 'API', 'a-', 'a_1', 'a'.repeat(50), 'a'.repeat(51)])
  check({ name })
for (const port of [0, 1.5, 65535, 65536]) check({ port })
check({ image: '  ' })
check({ healthPath: 'status' })
for (const change of [
  { minInstances: -1 },
  { maxInstances: 0 },
  { minInstances: 4 },
  { idleTimeoutSeconds: 4 },
  { idleTimeoutSeconds: 301 },
])
  check({ scaling: { ...scaling, ...change } })
check({}, { scaleToZero: false })
check({}, { accelerators: ['gpu'] })
for (const minVramGb of [0, 8])
  check({ accelerator: { kind: 'gpu', minVramGb } }, { accelerators: ['cpu'] })
check({}, { platformAuth: false })
check({ serverEnforcesAuth: true }, { platformAuth: false })
console.log(JSON.stringify(cases))
