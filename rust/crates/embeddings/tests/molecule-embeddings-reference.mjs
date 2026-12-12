import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, servicesUrl] = process.argv.slice(2)
const { createProvider, batchInputs, SERVICE_LIMITS, aiEmbeddingsMoleculeSecretDefinitions } =
  await import(pathToFileURL(module))
const configure = (apiKey = 'rust-molecule-fixture') =>
  createProvider({ apiKey, servicesUrl, dimensions: 2 })
const provider = configure()
assert.equal(provider.name, 'molecule')
assert.deepEqual(SERVICE_LIMITS, {
  maxInputs: 256,
  maxCharsPerInput: 32_000,
  maxTotalChars: 400_000,
})
const partitions = batchInputs(Array(13).fill('🦀'.repeat(16_000))).map((group) => group.length)
for (const url of ['http://example.test', 'https://example.test/?fixture=1']) {
  assert.throws(() => createProvider({ apiKey: 'rust-molecule-fixture', servicesUrl: url }))
}
const empty = await provider.embed({ input: [] })
const batch = await provider.embed({
  input: Array.from({ length: 257 }, (_, index) => `rust-input-${index}`),
})
const unicode = await provider.embed({ input: Array(13).fill('🦀'.repeat(16_000)) })
const query = await provider.embedQuery('rust-query')
const documents = await provider.embedDocuments(['rust-doc'])
const override = await provider.embed({ input: 'rust-override', model: 'rust-model' })
const usage = await provider.embed({ input: 'rust-partial-usage' })
const failures = []
for (const attempt of [
  () => configure('').embed({ input: [] }),
  () => provider.embed({ input: ['rust-first', '🦀'.repeat(16_001)] }),
]) {
  await assert.rejects(attempt, (error) => {
    failures.push([error.status, error.errorKey ?? null, error.retryAfterSeconds ?? null])
    return true
  })
}
for (const input of [
  'rust-budget-refusal',
  'rust-proxy-refusal',
  'rust-body-code',
  'rust-overlong-error',
  'rust-invalid-vectors',
  'rust-wrong-response-object',
  'rust-bad-json',
]) {
  await assert.rejects(provider.embed({ input }), (error) => {
    assert.doesNotMatch(error.message, /rust-private|rust-proxy-page/)
    failures.push([error.status, error.errorKey ?? null, error.retryAfterSeconds ?? null])
    return true
  })
}

process.stdout.write(
  JSON.stringify({
    empty,
    batch,
    unicode,
    query,
    documents,
    override,
    usage,
    failures,
    secrets: aiEmbeddingsMoleculeSecretDefinitions,
    partitions,
  }),
)
