import { assertDeployable, ENDPOINT_NAME_RE } from '@molecule/api-model-hosting'
const scaling = { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 60 }
const base = {
  name: 'example-1',
  image: 'model',
  port: 8080,
  healthPath: '/health',
  scaling,
  accelerator: { kind: 'cpu' },
  access: 'private',
}
const defaults = {
  accelerators: ['cpu', 'gpu'],
  regions: [],
  scaleToZero: true,
  idleTimeoutRange: [5, 60],
  platformAuth: true,
}
const cases = []
function check(changes, overrides = {}) {
  const spec = { ...base, ...changes }
  const caps = { ...defaults, ...overrides }
  let error = ''
  try {
    assertDeployable(spec, caps, 'test')
  } catch (e) {
    error = e.message
  }
  cases.push({ spec, caps, error, validName: ENDPOINT_NAME_RE.test(spec.name) })
}
for (const name of [
  '',
  'a',
  'aa',
  'a-',
  'a0',
  'ü',
  'A1',
  '1a',
  'a-2',
  'a'.repeat(50),
  'a'.repeat(51),
])
  check({ name })
for (const image of [null, '', '  ', 'foo']) check({ image })
for (const port of [0, 1, -1, 1.1, 65535, 65536]) check({ port })
for (const healthPath of [null, '', '/', 'foo']) check({ healthPath })
for (const key of Object.keys(scaling))
  for (const value of [-1, 0, 1, 1.5, 2, 4, 5, 60, 61])
    for (const scaleToZero of [true, false])
      check({ scaling: { ...scaling, [key]: value } }, { scaleToZero })
for (const accelerators of [[], ['cpu'], ['gpu'], ['cpu', 'gpu']])
  for (const accelerator of [
    { kind: 'cpu' },
    ...[null, -1, 0, 16].map((minVramGb) => ({ kind: 'gpu', minVramGb })),
  ])
    check({ accelerator }, { accelerators })
for (const access of ['public', 'private'])
  for (const serverEnforcesAuth of [true, false])
    check({ access, serverEnforcesAuth }, { platformAuth: false })
console.log(JSON.stringify(cases))
