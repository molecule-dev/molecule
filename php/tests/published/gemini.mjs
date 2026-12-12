import { createProvider } from '@molecule/api-ai-embeddings-gemini'
const requests = []
let mode = 'ok',
  attempt = 0
globalThis.fetch = async (url, opts) => {
  const data = JSON.parse(opts.body)
  requests.push({ url, body: data, key: opts.headers['x-goog-api-key'], redirect: opts.redirect })
  const status = mode === 'retry' && attempt++ === 0 ? 429 : mode === 'bad' ? 403 : 200
  return Response.json(
    status !== 200
      ? { error: { message: 'confidential', status: 'PERMISSION_DENIED' } }
      : {
          embeddings:
            mode === 'count'
              ? []
              : data.requests.map((_, i) => ({
                  values: mode === 'vector' ? [null] : [i + 1, -0.5],
                })),
          usageMetadata: { promptTokenCount: 3 },
        },
    { status, headers: { 'retry-after': '0' } },
  )
}
const config = { apiKey: 'fixture', baseUrl: 'https://example.test/v1beta/', maxBatchSize: 2 }
const provider = createProvider(config)
const cases = []
async function check(method, args, action = 'ok') {
  mode = action
  try {
    const result = await provider[method](...args)
    cases.push({ method, args, action, result })
  } catch (e) {
    cases.push({ method, args, action, error: e.message })
  }
}
await check('embedDocuments', [['a', 'b', 'c', 'd', 'e']])
await check('embedQuery', ['query'], 'retry')
await check('embed', [{ input: [] }])
for (const task of [
  'search',
  'question-answering',
  'fact-checking',
  'code-retrieval',
  'clustering',
  'classification',
  'similarity',
]) {
  for (const inputType of ['query', 'document'])
    await check('embed', [
      {
        input: ['hello', 'title: original'],
        inputType,
        task,
        dimensions: 128,
        model: 'test/model',
      },
    ])
}
await check('embedContent', [
  {
    inputs: [
      { text: 'content <|image|>', image: { data: 'gs://fixture/a', mimeType: 'image/png' } },
      {
        audio: { data: Uint8Array.of(0, 1, 2), mimeType: 'audio/wav' },
        video: { data: 'gs://fixture/v', mimeType: 'video/mp4' },
      },
    ],
  },
])
await check('embedContent', [{ inputs: [{ text: ' <|image|> ' }] }])
await check('embedContent', [{ inputs: [{ image: 'untyped' }] }])
for (const dimensions of [127, 3073, 300.5]) await check('embed', [{ input: 'bad', dimensions }])
for (const kind of ['count', 'vector', 'bad']) await check('embedQuery', ['x'], kind)
console.log(JSON.stringify({ config, cases, requests, modalities: provider.modalities }))
