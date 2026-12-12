import * as bond from '@molecule/api-bond'
import { deepStrictEqual } from 'node:assert'
const results = {}
function attempt(fn) {
  try {
    return fn()
  } catch (error) {
    return [error.message, error.cause?.message ?? '']
  }
}
for (const key of [
  'ai-agents',
  'ai-classification',
  'ai-decisions',
  'ai-rag',
  'ai-summarization',
  'channel',
  'model-hosting',
]) {
  const api = await import('@molecule/api-' + key)
  deepStrictEqual(Object.keys(api), [
    ...(key === 'model-hosting' ? ['ENDPOINT_NAME_RE', 'assertDeployable'] : []),
    'getAllProviders',
    'getProvider',
    'getProviderByName',
    'hasProvider',
    'requireProvider',
    ...(key === 'channel' ? ['requireProviderByName'] : []),
    'setProvider',
  ])
  const rows = []
  function snapshot() {
    const row = [
      api.getProvider()?.id ?? null,
      api.hasProvider(),
      api.hasProvider('a'),
      api.getProviderByName('a')?.id ?? null,
      [...api.getAllProviders().keys()],
      attempt(() => api.requireProvider().id),
      attempt(() => bond.validateBonds() ?? true),
    ]
    if (key === 'channel') row.push(attempt(() => api.requireProviderByName('a').id))
    rows.push(row)
  }
  snapshot()
  bond.bond(key, 'a', { id: 'direct' })
  snapshot()
  bond.unbondAll(key)
  api.setProvider('a', { id: 'first' })
  snapshot()
  api.setProvider('b', { id: 'second' })
  snapshot()
  api.setProvider({ id: 'explicit' })
  snapshot()
  bond.unbond(key)
  snapshot()
  bond.unbond(key, 'a')
  snapshot()
  bond.unexpectBond(key)
  bond.reset()
  results[key] = rows
}
console.log(JSON.stringify(results))
