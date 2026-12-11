import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const {
  aiSummarizationMoleculeSecretDefinitions,
  createProvider,
  DEFAULT_SERVICES_URL,
  SUMMARIZATION_SERVICE_LIMITS,
} = await import(pathToFileURL(process.argv[2]))
const servicesUrl = process.argv[3]
const config = { apiKey: 'rust-hosted-summary-fixture', servicesUrl }
const provider = createProvider(config)
const full = {
  text: 'rust-example',
  maxLength: 30,
  maxWords: 8,
  sentences: 1,
  attempts: 2,
  format: 'tldr',
  focus: 'rust-focus',
  model: 'rust-model',
  provider: 'rust-provider',
}
const networkCases = [
  full,
  ...[
    'rust-quota',
    'rust-unauthorized',
    'rust-gateway',
    'rust-bad-response',
    'rust-empty-response',
    'rust-code-and-retry',
    'rust-date-retry',
    'rust-oversized-refusal',
    'rust-oversized-success',
  ].map((text) => ({ text })),
]
const localCases = [
  { text: '' },
  { text: '🦀'.repeat(50_001) },
  { text: 'rust-invalid', attempts: 6 },
  { text: 'rust-invalid', maxWords: 0 },
  { text: 'rust-invalid', focus: '🦀'.repeat(1_001) },
]

async function summarize(client, input) {
  try {
    return await client.summarize(input)
  } catch (error) {
    assert.ok(!error.message.includes('rust-hosted-summary-fixture'))
    assert.ok(!error.message.includes('rust-upstream-private'))
    return {
      status: error.status,
      errorKey: error.errorKey ?? null,
      retryAfterSeconds: error.retryAfterSeconds ?? null,
    }
  }
}

const results = []
for (const input of [...networkCases, ...localCases]) results.push(await summarize(provider, input))
results.push(await summarize(createProvider({ ...config, apiKey: '' }), { text: 'rust-missing' }))
results.push(
  await summarize(createProvider({ ...config, timeoutMs: 150 }), { text: 'rust-timeout' }),
)

for (const endpoint of ['http://example.test', 'https://example.test/?auth=rust-invalid']) {
  assert.throws(() => createProvider({ ...config, servicesUrl: endpoint }))
}
process.stdout.write(
  JSON.stringify({
    results,
    name: provider.name,
    endpoint: DEFAULT_SERVICES_URL,
    limits: SUMMARIZATION_SERVICE_LIMITS,
    definitions: aiSummarizationMoleculeSecretDefinitions,
  }),
)
