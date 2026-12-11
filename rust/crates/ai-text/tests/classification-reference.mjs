import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const module = pathToFileURL(process.argv[2])
const { setProvider } = await import(new URL('../../api-ai/dist/index.js', module))
const { provider } = await import(module)
assert.equal(provider.name, 'llm')

const cases = [
  { chunks: ['Before ```json\n{"scores":{"rust-a":0.8,', '"rust-b":0.2}}\n``` after'] },
  { chunks: ['An empty fence ```JSON \n``` followed by {"scores":{"rust-b":0.7}}'] },
  { chunks: ['{"scores":{"rust-a":0.2},"scores":{"rust-a":0.9,"rust-b":-2}}'] },
  { chunks: ['{"scores":{"rust-a":1e309,"rust-b":0.6,"rust-c":[1e309]}}'] },
  { chunks: ['{"scores":{"rust-a":"0x1","rust-b":["0.4"],"rust-c":true,"rust-unrequested":1}}'] },
  { chunks: ['{"scores":{"rust-a":-0.0,"rust-b":null,"rust-c":"Infinity"}}'] },
  { chunks: ['{"scores":{"rust-a":0.3,"rust-a":0.6,"rust-b":0.6}} trailing'] },
  { chunks: ['{"scores":{"rust-a":0.4}}'], onlyUsage: true },
  { chunks: ['{"scores":[0.8],"private":"rust-private-output"}'], failure: 'scores' },
  {
    chunks: ['{"scores":{"rust-a":0.3,,"rust-b":0.2},"private":"rust-private-output"}'],
    failure: 'scores',
  },
  { chunks: ['{"scores":{"rust-b":0.8}}'], providerFails: true, failure: 'model' },
  { chunks: [], labels: [], failure: 'labels' },
  { chunks: [], provider: 'rust-unconfigured', failure: 'provider' },
]

const report = []
for (const [index, entry] of cases.entries()) {
  const input = {
    text: 'A synthetic rust fixture',
    labels: entry.labels ?? ['rust-a', 'rust-b', 'rust-c'],
    multiLabel: index % 2 === 0,
    instructions: index % 2 === 0 ? 'Use the synthetic test labels.' : undefined,
    model: 'rust-classifier-model',
    provider: entry.provider ?? (index % 2 === 0 ? 'rust-named' : undefined),
  }
  const calls = []
  const makeChat = (name) => ({
    name,
    async *chat({ system, messages, stream, model, temperature }) {
      calls.push({ name, system, messages, stream, model, temperature })
      for (const content of entry.chunks) yield { type: 'text', content }
      if (entry.providerFails) yield { type: 'error', message: 'rust-private-output' }
      yield { type: 'usage', usage: { inputTokens: 37, outputTokens: 29 } }
      if (!entry.onlyUsage) yield { type: 'done', usage: { inputTokens: 17, outputTokens: 9 } }
    },
  })
  setProvider(makeChat('rust-default'))
  setProvider('rust-named', makeChat('rust-named'))
  let expected
  let failed = false
  try {
    expected = await provider.classify(input)
  } catch (error) {
    assert.equal(typeof entry.failure, 'string')
    assert.ok(!error.message.includes('rust-private-output'))
    expected = entry.failure
    failed = true
  }
  assert.equal(failed, typeof entry.failure === 'string')
  report.push({
    input,
    chunks: entry.chunks,
    providerFails: entry.providerFails ?? false,
    onlyUsage: entry.onlyUsage ?? false,
    expected,
    calls,
  })
}
process.stdout.write(JSON.stringify(report))
