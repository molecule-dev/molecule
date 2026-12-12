import { createProvider } from '@molecule/api-ai-embeddings-gemini'
import { createProvider as ocr } from '@molecule/api-ocr-llm'
const rows = []
async function run(op, args, config = {}, status = 200, body) {
  const calls = []
  const options = { apiKey: 'fixture', baseUrl: 'https://fixture.invalid/v1beta/', ...config }
  const provider = createProvider(options)
  const row = { op, args, options, calls }
  globalThis.fetch = async (url, req) => {
    const data = JSON.parse(req.body)
    const result = body ?? {
      embeddings: data.requests.map((_, i) => ({ values: [i, 0.5, -1] })),
      usageMetadata: { promptTokenCount: data.requests.length + 2 },
    }
    const code = Array.isArray(status) ? status[calls.length] : status
    const raw = typeof result === 'string' ? result : JSON.stringify(result)
    calls.push({ url, method: req.method, headers: req.headers, data, code, raw })
    return new Response(raw, { status: code, headers: { 'retry-after': '0' } })
  }
  try {
    row.value = await provider[op](...args)
  } catch (e) {
    row.error = { message: e.message, status: e.status, code: e.code }
  }
  rows.push(row)
}
for (const task of [
  'search',
  'question-answering',
  'fact-checking',
  'code-retrieval',
  'classification',
  'clustering',
  'similarity',
]) {
  await run('embedQuery', ['abc'], { task })
  await run('embedDocuments', [['abc', 'title: t', 'task: existing']], { maxBatchSize: 2, task })
}
await run('embedDocuments', [[]])
await run('embed', [{ input: ['hello', 'world'], dimensions: 128, model: 'some / model' }], {
  applyPrefixes: false,
  apiKey: '',
})
for (const dimensions of [0, 127, 3073, 128.5, 3072])
  await run('embed', [{ input: 'a', dimensions }])
for (const baseUrl of [
  'ftp://invalid',
  'https://user@fixture.invalid',
  'https://fixture.invalid?a=1',
  'https://generativelanguage.googleapis.com/v1beta',
])
  await run('embedQuery', ['hello'], { baseUrl, apiKey: '' })
for (const image of [
  {},
  { image: 'url' },
  { audio: 'url' },
  { video: 'url' },
  {
    image: { mimeType: 'image/png', data: Uint8Array.of(0, 255) },
    audio: { mimeType: 'audio/wav', data: 'gs://fixture/a' },
    text: 'a <|image|> <|audio|>',
  },
])
  await run('embedContent', [{ inputs: [image] }])
for (const code of [400, 403, 429, 500, 502, 503, 302])
  await run('embedQuery', ['a'], {}, code, {
    error: { status: code === 400 ? 'INVALID_ARGUMENT' : 'sensitive' },
  })
for (const body of [
  'invalid',
  {},
  { embeddings: [{}] },
  { embeddings: [{ values: [] }] },
  { embeddings: [{ values: [1, 'a'] }] },
])
  await run('embedQuery', ['a'], {}, 200, body)
await run('embedQuery', ['retry'], {}, [500, 429, 503, 200])
const recognition = []
for (const [size, config, options, chunks] of [
  [3, {}, {}, ['  hello', ' world ']],
  [
    3001,
    { instructions: 'Keep spaces', language: 'de' },
    { language: 'ja' },
    ['\x60\x60\x60text\nabc\ndef\n\x60\x60\x60'],
  ],
  [64010, { temperature: 0, model: 'fixture', language: 'en' }, {}, ['']],
  [20, { maxOutputTokens: 78 }, {}, ['\x60\x60\x60partial']],
  [2, {}, {}, ['partial', null]],
]) {
  const row = { size, config, options, chunks }
  const ai = {
    async *chat(input) {
      row.input = input
      for (const content of chunks)
        yield content == null ? { type: 'error', errorKey: 'error.ocr' } : { type: 'text', content }
    },
  }
  try {
    row.value = await ocr({ ...config, ai }).recognize(
      { data: new Uint8Array(size).fill(19), mimeType: 'image/png' },
      options,
    )
  } catch (e) {
    row.error = { message: e.message, key: e.errorKey }
  }
  recognition.push(row)
}
console.log(JSON.stringify({ rows, recognition }, (_, v) => (v instanceof Uint8Array ? [...v] : v)))
