import { bond, unbondAll } from '@molecule/api-bond'
const result = {}
for (const slug of [
  'ai',
  'ai-agents',
  'ai-decisions',
  'ai-classification',
  'ai-rag',
  'ai-summarization',
]) {
  const api = await import('@molecule/api-' + slug)
  const steps = []
  function snapshot() {
    let current
    try {
      current = api.requireProvider()
    } catch (e) {
      current = e.message
    }
    steps.push([
      api.hasProvider(),
      api.hasProvider('a'),
      api.getProvider(),
      api.getProviderByName('b'),
      [...api.getAllProviders()],
      current,
    ])
  }
  snapshot()
  bond(slug, 'a', { id: 'direct' })
  snapshot()
  bond(slug, 'b', { id: 'also-direct' })
  snapshot()
  unbondAll(slug)
  api.setProvider('a', { id: 'original' })
  snapshot()
  api.setProvider('b', { id: 'other' })
  snapshot()
  api.setProvider('a', { id: 'replaced' })
  snapshot()
  api.setProvider({ id: 'explicit' })
  snapshot()
  api.setProvider('c', { id: 'third' })
  snapshot()
  result[slug] = steps
  if (slug === 'ai') {
    const image = { width: 400, height: 300 }
    result.image = [
      null,
      { known: false },
      { known: true, upperBoundTokens: 0 },
      { known: true, upperBoundTokens: 256, model: 'fixture' },
      { known: true, upperBoundTokens: Infinity },
      { known: true, upperBoundTokens: -1 },
      { known: true, upperBoundTokens: '1' },
    ].map((value) => api.estimateImageInputTokens({ estimateImageInputTokens: () => value }, image))
  }
}
console.log(JSON.stringify(result))
