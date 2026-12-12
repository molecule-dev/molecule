import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, baseUrl, phase] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(module).href)
if (phase === 'keyless') {
  const provider = createProvider({ apiKey: '', baseUrl, dimensions: 2, maxBatchSize: 2050 })
  const documents = await provider.embedDocuments(Array(2050).fill('rust-keyless-batch'))
  assert.ok(
    documents.every((vector) => vector.length === 2 && vector.every((value) => value === 0)),
  )
  const summary = [documents.length, await provider.embedQuery('rust-one')]
  for (const input of ['rust-redirect', 'rust-unauthorized']) {
    await assert.rejects(provider.embedQuery(input), (error) => {
      assert.doesNotMatch(error.message, /rust-private/)
      summary.push(error.status)
      return true
    })
  }
  process.stdout.write(JSON.stringify(summary))
} else {
  const provider = createProvider({
    apiKey: 'rust-openai-fixture',
    baseUrl,
    defaultModel: 'rust-fixture-model',
    dimensions: 2,
  })
  const reports = []
  for (const input of ['rust-sparse', 'rust-sparse-usage', 'rust-large']) {
    reports.push(await provider.embed({ input }))
  }
  process.stdout.write(JSON.stringify(reports))
}
