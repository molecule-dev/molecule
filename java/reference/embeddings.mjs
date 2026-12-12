import { createProvider } from '@molecule/api-ai-embeddings-openai'
const baseUrl = process.argv[2]
const out = []
const p = createProvider({ baseUrl: baseUrl + '/v1/', apiKey: 'fixture', maxBatchSize: 2 })
out.push(
  p.name,
  await p.embed({ input: [] }),
  await p.embed({ input: ['a', 'b', 'c'], dimensions: 2, model: 'custom' }),
  await p.embedQuery('q'),
  await p.embedDocuments(['d']),
)
for (const text of [
  'retry',
  'invalid',
  'index',
  'missing',
  'array',
  'json',
  'busy',
  'redirect',
  'unauthorized',
]) {
  try {
    out.push(await p.embedQuery(text))
  } catch (e) {
    out.push([e.message, e.status ?? 0])
  }
}
for (const options of [
  { baseUrl: 'ftp://example.test' },
  { maxBatchSize: 0 },
  { apiKey: '', baseUrl: 'https://api.openai.com' },
]) {
  try {
    await createProvider(options).embedQuery('no-call')
  } catch (e) {
    out.push(e.message)
  }
}
console.log(JSON.stringify(out))
