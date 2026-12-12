import { deepStrictEqual } from 'node:assert'
import * as registry from '@molecule/api-bond'
const result = {}
function error(action) {
  try {
    action()
  } catch (e) {
    return [e.message, e.cause?.message ?? '']
  }
  throw new Error('Expected missing provider')
}
for (const pkg of [
  'agent-run',
  'ai-embeddings',
  'ai-image-generation',
  'ai-speech',
  'ai-translation',
  'ai-vector-store',
  'ai-video-generation',
  'code-sandbox',
  'ocr',
  'paracrine',
  'web-search',
]) {
  const api = await import('@molecule/api-' + pkg)
  deepStrictEqual(Object.keys(api), [
    ...(pkg === 'paracrine'
      ? ['PARACRINE_AGENT_ID', 'PARACRINE_BOND_TYPE', 'PARACRINE_BROADCAST']
      : []),
    'getProvider',
    'hasProvider',
    ...(pkg === 'paracrine' ? ['isParacrineAgentId'] : []),
    'requireProvider',
    'setProvider',
  ])
  const key = pkg === 'agent-run' ? 'agent-runtime' : pkg
  const values = [
    api.hasProvider(),
    api.getProvider() === null,
    ...error(() => api.requireProvider()),
  ]
  if (pkg === 'code-sandbox') {
    values.push(...error(() => api.requireProvider('side')))
    api.setProvider({ id: 'named' }, 'side')
    values.push(api.hasProvider('side'), api.requireProvider('side').id, api.hasProvider())
  }
  if (pkg !== 'paracrine') values.push(...error(registry.validateBonds))
  else registry.validateBonds()
  const first = { id: 'first' }
  api.setProvider(first)
  registry.validateBonds()
  values.push(api.hasProvider(), api.getProvider() === first, registry.get(key) === first)
  registry.bond(key, { id: 'second' })
  values.push(api.requireProvider().id)
  registry.unbond(key)
  values.push(api.hasProvider())
  registry.unexpectBond(key)
  registry.reset()
  if (pkg === 'paracrine') {
    values.push(api.PARACRINE_BOND_TYPE, api.PARACRINE_BROADCAST, api.PARACRINE_AGENT_ID.source)
    for (const input of [
      '',
      '*',
      'X',
      'abc@de.f_1:foo-2',
      '-x',
      'é',
      'a'.repeat(128),
      'b'.repeat(129),
      123,
      null,
    ])
      values.push(api.isParacrineAgentId(input))
  }
  result[pkg] = values
}
console.log(JSON.stringify(result))
