import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, baseUrl, phase] = process.argv.slice(2)
const { createProvider, aiEmbeddingsGeminiSecretDefinitions, applyTaskPrefix } = await import(
  pathToFileURL(module).href
)
const provider = createProvider({
  apiKey: 'rust-gemini-fixture',
  baseUrl,
  dimensions: 128,
  maxBatchSize: 1,
})
if (phase === 'controls') {
  const gateway = createProvider({
    apiKey: '',
    baseUrl,
    defaultModel: 'rust-embedding-gateway',
    dimensions: 128,
    applyPrefixes: false,
  })
  const tasks = [
    'search',
    'question-answering',
    'fact-checking',
    'code-retrieval',
    'classification',
    'clustering',
    'similarity',
  ]
  const prefixes = tasks.flatMap((task) => [
    applyTaskPrefix('rust-fixture', task, 'query'),
    applyTaskPrefix('rust-fixture', task, 'document'),
  ])
  assert.deepEqual(await gateway.embedDocuments([]), [])
  const query = await gateway.embedQuery('rust-gateway-query')
  const documents = await gateway.embedDocuments(['rust-gateway-document', 'rust-gateway-retry'])
  const override = await gateway.embed({ input: 'rust-model-override', model: 'rust-alt-model' })
  process.stdout.write(JSON.stringify({ query, documents, override, prefixes }))
} else if (phase === 'errors') {
  const failures = []
  for (const input of ['rust-gemini-forbidden', 'rust-gemini-unknown', 'rust-gemini-large-error']) {
    await assert.rejects(provider.embed({ input }), (error) => {
      assert.doesNotMatch(error.message, /rust-private/)
      failures.push({ status: error.status, code: error.code ?? null })
      return true
    })
  }
  process.stdout.write(JSON.stringify(failures))
} else {
  const query = await provider.embed({
    input: ['rust-gemini-decimal-usage', 'rust-gemini-invalid-usage'],
    task: 'question-answering',
    inputType: 'query',
  })
  const multimodal = await provider.embedContent({
    inputs: [
      {
        text: '\uFEFFrust-caption <|image|> \u0085<|audio|>\uFEFF',
        image: { mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) },
        audio: { mimeType: 'audio/wav', data: 'gs://rust-fixture/rust-sample.wav' },
      },
    ],
  })
  process.stdout.write(JSON.stringify([[query, multimodal], aiEmbeddingsGeminiSecretDefinitions]))
}
