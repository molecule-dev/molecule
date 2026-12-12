import { createProvider } from '@molecule/api-ai-embeddings-openai'
import { createClassifier } from '@molecule/api-content-moderation-openai'
const isEmbedding = process.argv[2] === 'embeddings'
const request = { input: 'hello' }
const entry = {
  flagged: true,
  categories: { b: true, a: false, c: false },
  category_scores: { b: 0.1, a: 0.1, c: 0.9 },
}
const valid = { results: [entry] }
const tests = isEmbedding
  ? [
      ['embed', [{ input: [] }]],
      ['embedQuery', ['single']],
      ['embedDocuments', [['hi', 'there', '!']]],
      ['embed', [{ input: ['a', 'b', 'c', 'd', 'e'], model: 'fixture', dimensions: 3 }]],
      ['embed', [request], undefined, [429, 503, 529, 200]],
      ['embed', [request], undefined, [429, 429, 429, 429]],
      ['embed', [request], undefined, [503, 503, 503, 503]],
      ['embed', [request], undefined, [200], { apiKey: '' }],
      ['embed', [request], undefined, [200], { apiKey: '', baseUrl: 'https://api.openai.com/' }],
      ['embed', [request], undefined, [200], { maxBatchSize: 0 }],
      ['embed', [request], undefined, [200], { baseUrl: 'https://name@example.test' }],
      ...[
        'bad',
        [],
        {},
        ...[
          [null],
          [{ index: -1 }],
          [{ index: 1 }],
          [{ index: 0, embedding: [] }],
          [
            { index: 0, embedding: [1] },
            { index: 0, embedding: [2] },
          ],
          [{ index: 0, embedding: ['1'] }],
          [{ index: 0, embedding: [2] }],
        ].map((data) => ({ data, usage: { prompt_tokens: -1, total_tokens: 1.2 } })),
      ].map((body) => ['embed', [request], body]),
    ]
  : [
      ['check', ['Text', {}]],
      ['check', ['Text', { threshold: 0.9 }]],
      ['check', ['Text', { categories: ['a', 'b'], threshold: 0.3 }]],
      ['checkImage', [4, { mimeType: 'image/png' }]],
      [
        'checkImage',
        [2, {}],
        undefined,
        [200],
        { baseUrl: 'https://example.test/v1/', model: 'custom' },
      ],
      ['check', ['Text', {}], undefined, [200], { apiKey: '' }],
      ...[
        'bad',
        [],
        {},
        { results: [{}] },
        ...[-1, 2, null, '0'].map((score) => ({
          results: [{ ...entry, category_scores: { b: score } }],
        })),
      ].map((body) => ['check', ['test', {}], body]),
    ]
const rows = []
for (const [op, args, body, statuses = [200], config = {}] of [
  ...tests,
  ...[301, 401, 403, 500].map((status) => [
    tests[0][0],
    isEmbedding ? [request] : ['test', {}],
    { error: 'private text' },
    [status],
  ]),
]) {
  const row = { op, args, config, requests: [] }
  globalThis.fetch = async (url, o) => {
    const data = JSON.parse(o.body)
    const status = statuses[row.requests.length] ?? 200
    const payload =
      body ??
      (isEmbedding
        ? {
            data: data.input
              .map((_, index) => ({ index, embedding: [index, row.requests.length] }))
              .reverse(),
            model: 'reported',
            usage: { prompt_tokens: 2, total_tokens: 5 },
          }
        : valid)
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload)
    row.requests.push({
      request: [url, o.method, new Headers(o.headers).get('authorization'), data],
      status,
      raw,
    })
    return new Response(raw, { status, headers: { 'retry-after': '0' } })
  }
  try {
    const p = (isEmbedding ? createProvider : createClassifier)({
      apiKey: 'fixture',
      baseUrl: 'https://example.test',
      maxBatchSize: 2,
      ...config,
    })
    row.value = await p[op](...(op === 'checkImage' ? [Buffer.alloc(args[0], 255), args[1]] : args))
  } catch (e) {
    row.error = [e.status, e.message]
  }
  rows.push(row)
}
console.log(JSON.stringify(rows))
