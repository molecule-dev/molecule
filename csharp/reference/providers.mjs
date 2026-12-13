import assert from 'node:assert/strict'
import * as registry from '@molecule/api-bond'

const names = [
  'agent-run',
  'ai-embeddings',
  'ai-image-generation',
  'ai-speech',
  'ai-translation',
  'ai-vector-store',
  'ai-video-generation',
  'code-sandbox',
  'ocr',
  'web-search',
]
function errorOf(fn) {
  try {
    fn()
  } catch (error) {
    return [error.message, error.cause?.message ?? null]
  }
  throw new Error('Expected failure')
}
const results = {}
for (const name of names) {
  const pkg = '@molecule/api-' + name
  const api = await import(pkg)
  assert.deepEqual(Object.keys(api), [
    'getProvider',
    'hasProvider',
    'requireProvider',
    'setProvider',
  ])
  const category = name === 'agent-run' ? 'agent-runtime' : name
  const cases = (results[pkg] = [])
  for (const slot of name === 'code-sandbox' ? [undefined, 'worker'] : [undefined]) {
    const value = { label: 'first' }
    const result = [
      api.hasProvider(slot),
      api.getProvider(slot),
      errorOf(() => api.requireProvider(slot)),
    ]
    api.setProvider(value, slot)
    result.push(
      api.hasProvider(slot),
      api.requireProvider(slot) === value,
      registry.get(category, slot) === value,
    )
    if (slot === undefined) registry.bond(category, { label: 'second' })
    else registry.bond(category, slot, { label: 'second' })
    result.push(api.getProvider(slot).label)
    registry.configure({ strict: true })
    result.push(errorOf(() => api.setProvider(value, slot)))
    registry.configure({ strict: false })
    result.push(registry.unbond(category, slot), api.hasProvider(slot))
    cases.push(result)
  }
}
registry.bond('code-sandbox', 'worker', {})
const validation = errorOf(registry.validateBonds)
console.log(JSON.stringify({ results, validation }))
