import { provider } from '@molecule/api-ai-vector-store-memory'
import { setProvider as vectors } from '@molecule/api-ai-vector-store'
import { setProvider as embeddings } from '@molecule/api-ai-embeddings'
import { indexDocuments, search, removeDocuments } from '@molecule/api-semantic-search'
const collection = 'test'
const empty = await indexDocuments({ collection, documents: [] })
const calls = []
const encode = (text) => [Number(text.startsWith('a')), Number(text.endsWith('t'))]
vectors(provider)
embeddings({
  async embed({ model, input }) {
    const texts = Array.isArray(input) ? input : [input]
    calls.push([model, ...texts])
    return { embeddings: texts.map(encode) }
  },
  async embedQuery(text) {
    calls.push(['query', text])
    return encode(text)
  },
  async embedDocuments(texts) {
    calls.push(['documents', ...texts])
    return texts.map(encode)
  },
})
const steps = []
for (let n = 0; n < 10; n++) {
  const model = n % 2 ? 'custom' : undefined
  const documents = ['apple', 'bee', 'apricot', 'fruit'].map((text, i) => ({
    text,
    id: String(i),
    metadata: { index: i, round: n },
  }))
  const indexed = await indexDocuments({ collection, documents, model })
  const tests = []
  for (const deleted of [false, true]) {
    if (deleted) await removeDocuments({ collection, ids: ['1', '2', 'nonexistent'] })
    for (const query of ['a', 'bat', 'b'])
      for (const opts of [
        {},
        { minScore: 0.1 },
        { topK: 1 },
        { filter: [{ field: 'index', operator: 'gt', value: 1 }] },
      ]) {
        const params = { collection, query, model, ...opts }
        tests.push({ deleted, params, hits: await search(params) })
      }
  }
  steps.push({ model, documents, indexed, tests })
}
console.log(JSON.stringify({ empty, calls, steps }))
