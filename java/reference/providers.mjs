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
  result[pkg] = values
}
console.log(JSON.stringify(result))
