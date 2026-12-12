import * as gemini from '@molecule/api-ai-embeddings-gemini'
import * as openai from '@molecule/api-ai-embeddings-openai'
const traces = {}
async function sample(vendor, method, arg, replies, options = {}) {
  const config = { baseUrl: 'https://example.test/v1/', apiKey: 'fixture', ...options }
  const calls = []
  const trace = { config, method, arg, replies, calls }
  globalThis.fetch = async (url, init) => {
    const [status, data, after = '0'] = replies[calls.length]
    calls.push([
      url,
      init.method,
      Object.fromEntries(new Headers(init.headers)),
      JSON.parse(init.body),
      init.redirect,
    ])
    if (status === 0) throw Error('private connection detail')
    return new Response(typeof data === 'string' ? data : JSON.stringify(data), {
      status,
      headers: { 'retry-after': after },
    })
  }
  try {
    const p = vendor.createProvider(config)
    trace.result = await p[method](arg)
  } catch (error) {
    trace.error = { message: error.message, status: error.status, code: error.code }
  }
  const key = vendor === openai ? 'openai' : 'gemini'
  ;(traces[key] ??= []).push(trace)
}
const vector = { index: 0, embedding: [1, -0.5] }
const good = [
  200,
  { data: [vector], model: 'returned', usage: { prompt_tokens: 2, total_tokens: 3 } },
]
const pair = [
  200,
  { data: [{ index: 1, embedding: [2, 1] }, vector], usage: { prompt_tokens: 1, total_tokens: 2 } },
]
await sample(openai, 'embedDocuments', [], [])
await sample(openai, 'embedQuery', 'hello', [good])
await sample(openai, 'embedDocuments', ['a', 'b'], [pair], {
  apiKey: '',
  baseUrl: 'http://localhost:9030',
})
await sample(
  openai,
  'embed',
  { input: ['a', 'b', 'c', 'd', 'e'], model: 'test', dimensions: 2 },
  [pair, pair, good],
  { maxBatchSize: 2 },
)
await sample(openai, 'embed', { input: 'q' }, [[429, {}], [503, {}], [529, {}], good], {
  defaultModel: 'mine',
  dimensions: 2,
})
for (const config of [
  { maxBatchSize: 0 },
  { maxBatchSize: 1.5 },
  { apiKey: '', baseUrl: 'https://api.openai.com' },
  { baseUrl: 'bad' },
  { baseUrl: 'https://example.test?query' },
  { baseUrl: 'ftp://example.test' },
])
  await sample(openai, 'embedQuery', 'q', [], config)
for (const status of [0, 301, 400, 401, 403, 429, 500, 503, 529])
  await sample(openai, 'embedQuery', 'q', Array(4).fill([status, { message: 'private' }]))
for (const body of [
  '{',
  null,
  [],
  {},
  { data: [vector, vector] },
  { data: [null] },
  { data: [{ index: 1, embedding: [1] }] },
  { data: [{ index: 0, embedding: [] }] },
  { data: [{ index: 0, embedding: [null] }] },
  { data: [vector], model: 45, usage: { prompt_tokens: -1, total_tokens: 0.1 } },
])
  await sample(openai, 'embed', { input: 'sample' }, [[200, body]])
const ok = [200, { embeddings: [{ values: [1, -1] }], usageMetadata: { promptTokenCount: 2 } }]
await sample(gemini, 'embedQuery', 'hello', [ok])
await sample(gemini, 'embedDocuments', [], [])
await sample(gemini, 'embedDocuments', ['one', 'two', 'three'], [ok, ok, ok], {
  maxBatchSize: 1.9,
  apiKey: '',
  dimensions: 128,
  defaultModel: 'custom/model',
})
for (const task of [
  'search',
  'clustering',
  'classification',
  'similarity',
  'fact-checking',
  'question-answering',
  'code-retrieval',
]) {
  for (const inputType of ['document', 'query'])
    await sample(gemini, 'embed', { input: 'x', task, inputType, dimensions: 3072 }, [ok])
}
for (const input of ['task: hello', 'title: foo']) await sample(gemini, 'embed', { input }, [ok])
await sample(
  gemini,
  'embedContent',
  {
    inputs: [
      {
        text: ' hello <|image|> <|audio|> ',
        image: { data: 'gs://example/item', mimeType: 'image/png' },
        audio: { data: [1, 2, 3], mimeType: 'audio/wav' },
        video: { data: [0, 255], mimeType: 'video/mp4' },
      },
    ],
  },
  [ok],
  { applyPrefixes: false },
)
for (const item of [
  {},
  { text: '<|image|>' },
  { image: 'url' },
  { video: 'url' },
  { audio: 'url' },
])
  await sample(gemini, 'embedContent', { inputs: [item] }, [])
for (const dimensions of [0, 127, 128.2, 3073])
  await sample(gemini, 'embed', { input: 'q', dimensions }, [])
for (const config of [
  { baseUrl: gemini.GEMINI_EMBEDDINGS_DEFAULT_BASE_URL, apiKey: '' },
  { baseUrl: 'ftp://example.test' },
  { baseUrl: 'https://example.test?data' },
])
  await sample(gemini, 'embedQuery', 'q', [], config)
for (const status of [0, 301, 400, 401, 403, 429, 500, 503, 529])
  await sample(
    gemini,
    'embedQuery',
    'q',
    Array(4).fill([
      status,
      { error: { status: status === 403 ? 'PERMISSION_DENIED' : 'private', message: 'private' } },
    ]),
  )
for (const body of [
  '{',
  null,
  [],
  {},
  { embeddings: [{}, {}] },
  { embeddings: [null] },
  { embeddings: [{ values: [] }] },
  { embeddings: [{ values: [null] }] },
])
  await sample(gemini, 'embed', { input: 'sample' }, [[200, body]])
await sample(gemini, 'embedQuery', 'hello', [[429, {}], [500, {}], [503, {}], ok])
console.log(JSON.stringify(traces))
