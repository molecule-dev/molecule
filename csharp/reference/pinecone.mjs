import assert from 'node:assert/strict'
const rows = []
let calls, metric
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init)
  const url = new URL(req.url)
  const body = req.body ? await req.json() : null
  assert.equal(req.headers.get('api-key'), 'test-key')
  calls.push({
    url: req.url,
    method: req.method,
    body,
    version: req.headers.get('x-pinecone-api-version'),
  })
  const name = url.pathname.split('/').pop()
  const desc = {
    name,
    dimension: 2,
    metric: metric === 'inner_product' ? 'dotproduct' : metric,
    host: 'sample.svc.example.pinecone.io',
    status: { ready: true, state: 'Ready' },
    spec: { serverless: { cloud: 'aws', region: 'us-east-1' } },
  }
  const values = [
    { id: 'a', values: [1, 0], score: 0.2, metadata: { _content: 'text', tag: 1 } },
    { id: 'b', values: [0, 1], score: 0.9, metadata: { _content: 'only' } },
    { id: 'c', values: [0.3, 0.4], score: 0, metadata: {} },
  ]
  let result =
    url.pathname === '/indexes' && req.method === 'GET'
      ? { indexes: ['mol-z', 'other', 'mol-a'].map((name) => ({ ...desc, name })) }
      : url.pathname.startsWith('/indexes')
        ? desc
        : name === 'query'
          ? { matches: values, namespace: '' }
          : name === 'fetch'
            ? { vectors: Object.fromEntries(values.map((v) => [v.id, v])) }
            : name === 'upsert'
              ? { upsertedCount: body.vectors?.length ?? 0 }
              : {}
  return Response.json(result)
}
const { createProvider } = await import('@molecule/api-ai-vector-store-pinecone')
for (metric of ['cosine', 'euclidean', 'inner_product']) {
  const p = createProvider({ apiKey: 'test-key', waitUntilReady: false })
  calls = []
  const collection = metric.replace('_', '-')
  await p.createCollection({ name: collection, dimension: 2, metric })
  const list = await p.listCollections()
  const records = Array.from({ length: 207 }, (_, i) => ({
    id: String(i),
    embedding: [i, 1],
    metadata: { n: i },
    content: 'note ' + i,
  }))
  await p.upsert({ collection, records })
  const queries = []
  for (const op of [null, 'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'many']) {
    const filter =
      op === 'many'
        ? [
            { field: 'a', operator: 'gt', value: 1 },
            { field: 'b', operator: 'eq', value: true },
          ]
        : op
          ? [{ field: 'n', operator: op, value: op === 'in' ? [1, 2] : 2 }]
          : undefined
    const options = {
      collection,
      embedding: [1, 2],
      filter,
      ...(op ? { topK: 4, minScore: 0.6 } : {}),
    }
    queries.push({ options, result: await p.query(options) })
  }
  const fetched = await p.fetch({ collection, ids: ['a', 'b', 'c'] })
  await p.delete({ collection, ids: ['a', 'b'] })
  await p.upsert({ collection, records: [] })
  await p.delete({ collection, ids: [] })
  assert.deepEqual(await p.fetch({ collection, ids: [] }), [])
  await p.deleteCollection(collection)
  rows.push({ collection, metric, list, queries, calls, fetched, records })
}
console.log(JSON.stringify(rows))
