import { readFile } from 'node:fs/promises'
import * as bond from '@molecule/api-bond'
import assert from 'node:assert/strict'
const profiles = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/registries.json', import.meta.url)),
)
const results = {}
const failure = (fn) => {
  try {
    fn()
  } catch (e) {
    return e.message
  }
  throw new Error('Expected missing provider')
}
for (const [dir, { name, type, named, required }] of Object.entries(profiles)) {
  const api = await import(name)
  const cases = []
  const capture = () => {
    const one = api.getProvider()
    const value = { one, present: api.hasProvider() }
    if (api.requireProvider)
      value.required = one ? api.requireProvider() : failure(api.requireProvider)
    if (named)
      Object.assign(value, {
        all: Object.fromEntries(api.getAllProviders()),
        first: api.getProviderByName('first'),
        found: api.hasProvider('second'),
      })
    cases.push(value)
  }
  const extra = {}
  const methods = ['getProvider', 'hasProvider', 'setProvider']
  if (dir !== 'staging') methods.push('requireProvider')
  if (named) methods.push('getProviderByName', 'getAllProviders')
  capture()
  if (required) assert.match(failure(bond.validateBonds), new RegExp(type))
  if (named) {
    api.setProvider('first', { id: 1 })
    capture()
    api.setProvider('second', { id: 2 })
    capture()
    api.setProvider({ id: 3 })
    capture()
    bond.unbond(type)
    capture()
    bond.unbond(type, 'first')
    capture()
  }
  api.setProvider({ id: 4 })
  capture()
  assert.equal(bond.get(type).id, 4)
  api.setProvider({ id: 5 })
  capture()
  if (dir === 'model-hosting') {
    methods.push('ENDPOINT_NAME_RE', 'assertDeployable')
    const scaling = { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 20 }
    const base = {
      name: 'core-1',
      image: 'service',
      port: 8000,
      healthPath: '/health',
      scaling,
      accelerator: { kind: 'cpu' },
      access: 'private',
    }
    const caps = {
      scaleToZero: true,
      idleTimeoutRange: [10, 30],
      accelerators: ['cpu', 'gpu'],
      platformAuth: true,
    }
    const gpu = { accelerator: { kind: 'gpu', minVramGb: 1 } }
    extra.rows = [
      ...['a', 'a0', 'a-', 'abc-2', 'A1', '1a', 'a'.repeat(50), 'a'.repeat(51)].map((name) => [
        { name },
      ]),
      [{ image: '  ' }],
      ...[0, 1, 1.5, 65535, 65536].map((port) => [{ port }]),
      [{ healthPath: 'x' }],
      ...[
        { minInstances: -1 },
        { maxInstances: 0 },
        { minInstances: 3 },
        ...[9, 10, 30, 31].map((idleTimeoutSeconds) => ({ idleTimeoutSeconds })),
      ].map((p) => [{ scaling: { ...scaling, ...p } }]),
      [{}, { scaleToZero: false }],
      [{}, { accelerators: ['gpu'] }],
      [gpu],
      [gpu, { accelerators: ['cpu'] }],
      [{ accelerator: { kind: 'gpu', minVramGb: 0 } }],
      [{}, { platformAuth: false }],
      [{ serverEnforcesAuth: true }, { platformAuth: false }],
    ].map(([patch, c]) => {
      const spec = { ...base, ...patch },
        capabilities = { ...caps, ...c }
      let message = null
      try {
        api.assertDeployable(spec, capabilities, 'local')
      } catch (e) {
        message = e.message
      }
      return [spec, capabilities, api.ENDPOINT_NAME_RE.test(spec.name), message]
    })
  }
  if (dir === 'channel') {
    methods.push('requireProviderByName')
    extra.missing = failure(() => api.requireProviderByName('missing'))
    extra.found = api.requireProviderByName('second')
  }
  if (dir === 'ai') {
    methods.push('estimateImageInputTokens')
    const image = { width: 400, height: 300 }
    extra.absent = [null, {}].map((p) => api.estimateImageInputTokens(p, image))
    extra.estimates = [
      null,
      {},
      { known: 1, upperBoundTokens: 1 },
      { known: false, upperBoundTokens: 2 },
      ...[0, 1.5, -1, '5', null].map((upperBoundTokens) => ({ known: true, upperBoundTokens })),
    ].map((value) => [
      value,
      api.estimateImageInputTokens(
        {
          estimateImageInputTokens(arg) {
            assert.deepEqual(arg, image)
            return value
          },
        },
        image,
      ),
    ])
  }
  if (dir === 'moderation') {
    methods.push('hasClassifier', 'getClassifier', 'setClassifier', 'requireClassifier')
    extra.error = failure(api.requireClassifier)
    api.setClassifier({ id: 1 })
    extra.values = [api.hasClassifier(), api.getClassifier(), api.requireClassifier()]
  }
  if (dir === 'project-archive') {
    methods.push(
      'ARCHIVE_FORMAT_VERSION',
      'getExternalStateProviders',
      'getExternalStateProvider',
      'hasExternalStateProviders',
      'setExternalStateProvider',
    )
    api.setExternalStateProvider({ kind: 'db', id: 7 })
    extra.values = [
      api.ARCHIVE_FORMAT_VERSION,
      api.hasExternalStateProviders(),
      api.getExternalStateProvider('db'),
      Object.fromEntries(api.getExternalStateProviders()),
    ]
  }
  if (dir === 'paracrine') {
    methods.push(
      'PARACRINE_AGENT_ID',
      'PARACRINE_BOND_TYPE',
      'PARACRINE_BROADCAST',
      'isParacrineAgentId',
    )
    extra.values = [api.PARACRINE_BOND_TYPE, api.PARACRINE_BROADCAST]
    extra.ids = [
      '',
      '*',
      'a',
      'node:abc-1_2@3.4',
      '-bad',
      'x'.repeat(128),
      'x'.repeat(129),
      'abc\n',
      false,
    ].map((id) => [id, api.isParacrineAgentId(id)])
  }
  if (dir === 'staging') {
    methods.push('branchToSlug')
    extra.slugs = [
      'refs/heads/Feature/foo+bar',
      '--UPPER CASE--',
      'café',
      'x'.repeat(52),
      '',
      '/hello/',
    ].flatMap((branch) => [0, 4, 40, -2].map((n) => [branch, n, api.branchToSlug(branch, n)]))
  }
  assert.deepEqual(Object.keys(api).sort(), methods.sort(), name)
  results[dir] = { cases, extra }
}
console.log(JSON.stringify(results))
