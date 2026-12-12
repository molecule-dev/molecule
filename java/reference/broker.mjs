import { createProvider as geo } from '@molecule/api-geolocation-molecule'
import { createProvider as decide } from '@molecule/api-ai-decisions-molecule'
import { createProvider as search } from '@molecule/api-web-search-molecule'
import { createProvider as push } from '@molecule/api-push-notifications-molecule'
import { createProvider as content } from '@molecule/api-web-content-molecule'
import { createProvider as images } from '@molecule/api-ai-image-generation-molecule'
import { createProvider as speech } from '@molecule/api-ai-speech-molecule'
import { createProvider as embed } from '@molecule/api-ai-embeddings-molecule'
import { createProvider as summary } from '@molecule/api-ai-summarization-molecule'
const factories = { summary, embed, speech, content, images, geo, decide, search, push }
const sub = { endpoint: 'https://example.invalid/send', keys: { auth: 'a', p256dh: 'key' } }
const input = {
  state: 'sample',
  questions: { q: { type: 'yesNo', instructions: 'Visible?' } },
  model: 'omit',
  minConfidence: 0,
  images: [],
}
const cases = {
  summary: [
    'summarize',
    [{ text: 'hello', maxWords: 9, format: 'bullets', provider: 'unused', model: 'unused' }],
    { summary: 'test', attempts: 1, withinCap: true, usage: { inputTokens: 9, outputTokens: 1 } },
  ],
  embed: [
    'embed',
    [{ input: ['hello', 'world'], model: 'selected', dimensions: 2 }],
    {
      embeddings: [
        [1, 0],
        [0, 1],
      ],
      model: 'hosted',
      usage: { promptTokens: 3, totalTokens: 4 },
    },
  ],
  speech: [
    'synthesize',
    [{ input: 'Hello', instructions: 'ignored' }],
    { audio: 'AQID', contentType: 'audio/wav' },
  ],
  content: [
    'fetch',
    [
      { url: 'https://example.invalid' },
      { format: 'text', mode: 'browser', includeLinks: false, settleMs: 0 },
    ],
    {
      content: 'hello',
      title: 'test',
      links: [{ url: 'url', text: 'Hi' }],
      statusCode: 200,
      truncated: false,
    },
  ],
  images: [
    'generate',
    [
      {
        prompt: 'Test',
        quality: 'low',
        model: 'gpt-image-1',
        size: '1024x1024',
        n: 1,
        style: 'unused',
        responseFormat: 'url',
      },
    ],
    {
      model: 'gpt-image-1',
      images: [{ url: 'remove', base64: 'AQID', revisedPrompt: 'Example', seed: 0 }],
    },
  ],
  geo: ['geocode', ['Río'], [{ lat: 1.5, lng: -2.75, formattedAddress: 'Location' }]],
  decide: [
    'decide',
    [input],
    {
      answers: { q: { type: 'yesNo', answer: true, confidence: 0.99 } },
      model: 'hosted',
      usage: { inputTokens: 12, outputTokens: 4 },
    },
  ],
  search: [
    'search',
    ['JVM', { count: 0, country: 'us', searchLang: 'en' }],
    { query: 'JVM', results: [{ title: 'Result', url: 'https://example.invalid' }] },
  ],
  push: [
    'send',
    [sub, { title: 'Title' }, { ttl: 42 }],
    { statusCode: 201, headers: {}, body: 'ok' },
  ],
}
async function run(
  id,
  method,
  args,
  data,
  status = 200,
  apiKey = 'fixture',
  servicesUrl = 'https://example.invalid/api///',
) {
  const requests = []
  const response = typeof data === 'string' ? data : JSON.stringify(data)
  globalThis.fetch = async (url, options) => {
    const headers = new Headers(options.headers)
    requests.push([
      url,
      options.method,
      headers.get('authorization'),
      headers.get('content-type'),
      JSON.parse(options.body),
    ])
    return new Response(response, { status, headers: { 'retry-after': '2.3' } })
  }
  let result
  try {
    const provider = factories[id]({ apiKey, servicesUrl })
    if (method === 'key')
      result = [
        provider.getPublicKey(),
        ...(await Promise.all([provider.fetchPublicKey(), provider.fetchPublicKey()])),
        provider.getPublicKey(),
      ]
    else if (method === 'url') result = true
    else if (method === 'transcribe')
      result = await provider.transcribe({
        ...args[0],
        audio: Buffer.from(args[0].audio, 'base64'),
      })
    else if (method === 'synthesize') {
      const r = await provider.synthesize(...args)
      result = { ...r, audio: Buffer.from(r.audio).toString('base64') }
    } else result = await provider[method](...args)
  } catch (e) {
    result = {
      message: e.message,
      status: e.status,
      errorKey: e.errorKey,
      retryAfterSeconds: e.retryAfterSeconds,
      statusCode: e.statusCode,
      headers: e.headers,
      body: e.body,
    }
  }
  console.log(
    JSON.stringify({ id, method, args, response, status, apiKey, servicesUrl, requests, result }),
  )
}
for (const [id, [method, args, data]] of Object.entries(cases)) {
  await run(id, method, args, data)
  await run(id, method, args, data, 200, '')
  for (const status of [400, 401, 402, 403, 413, 429, 500, 502, 503]) {
    await run(id, method, args, { error: 'rejected', errorKey: 'example' }, status)
    await run(id, method, args, {}, status)
    await run(id, method, args, 'invalid!', status)
  }
  for (const url of [
    'http://localhost:9000',
    'http://[::1]:8000',
    'http://127.0.0.1',
    'http://10.2.3.4',
    'http://172.31.0.1',
    'http://172.32.0.1',
    'http://192.168.3.1',
    'http://host.docker.internal',
    'https://example.com',
    'http://example.org',
    'ftp://localhost',
    'bogus',
  ])
    await run(id, 'url', [], {}, 200, 'fixture', url)
}
for (const value of ['', '  ', 'x'.repeat(301), 'a'.repeat(300)])
  await run('geo', 'geocode', [value], [])
for (const pair of [
  [-90, 180],
  [90, -180],
  [0, 0],
  [90.01, 0],
  [0, -181],
])
  await run('geo', 'reverseGeocode', pair, [])
for (let i = 0; i < 60; i++)
  await run(
    'geo',
    'distance',
    [{ lat: i - 40, lng: i }, { lat: i, lng: i - 80 }, i % 2 ? 'km' : 'mi'],
    [],
  )
for (const value of ['', 'x'.repeat(401), 'a'.repeat(400)])
  await run('search', 'search', [value, { country: '', searchLang: '' }], {
    query: value,
    results: [],
  })
for (const value of [
  { questions: {} },
  { questions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, input.questions.q])) },
  { state: 'x'.repeat(100001) },
])
  await run('decide', 'decide', [{ ...input, ...value }], {})
for (const statusCode of [404, 410, 429, 500])
  await run('push', 'send', cases.push[1], { statusCode, headers: { retry: '1' }, body: 'gone' })
for (const value of [
  {},
  { endpoint: 'x' },
  { ...sub, endpoint: 'x'.repeat(2049) },
  { ...sub, keys: { auth: 'x'.repeat(513), p256dh: 'k' } },
])
  await run('push', 'send', [value, { title: 'test' }], {})
for (const title of ['', 'x'.repeat(3072)]) await run('push', 'send', [sub, { title }], {})
await run('push', 'generateVapidKeys', [], {})
await run('push', 'key', [], { publicKey: 'test-key' })

for (const args of [
  [{}],
  [{ html: 'x', url: 'https://example.invalid' }],
  [{ html: '' }],
  [{ html: 'x', baseUrl: 'ftp://example.invalid' }],
  [{ url: 'https://example.invalid' }],
  [
    { html: '<h1>Hi</h1>', baseUrl: 'https://example.invalid' },
    { includeLinks: true, format: 'markdown', mode: 'raw' },
  ],
])
  await run('content', 'extract', args, { content: 'Hi' })
for (const o of [
  { format: 'html' },
  { mode: 'local' },
  { settleMs: 1.5 },
  { settleMs: -1 },
  { settleMs: 1e6 },
  {},
])
  await run('content', 'fetch', [{ url: 'https://example.invalid' }, o], { content: 'Hi' })
for (const url of ['', 'not-a-url', 'ftp://example.invalid', 'a'.repeat(2049)])
  await run('content', 'fetch', [{ url }], {})
for (const opt of [
  { prompt: '' },
  { prompt: 'x'.repeat(2001) },
  { size: 'invalid' },
  { model: 'unserved' },
  { quality: 'auto' },
  { n: 0 },
  { n: 1.5 },
  { n: 5 },
  { n: 4 },
])
  await run('images', 'generate', [{ prompt: 'x', ...opt }], {})

for (const speed of [0, 0.5, 2])
  await run(
    'speech',
    'synthesize',
    [{ input: 'hello', speed, voice: 'echo', model: 'custom', responseFormat: 'wav' }],
    { audio: 'AQID', contentType: 'audio/wav' },
  )
for (const extra of [
  {},
  { filename: 'test.wav', model: 'custom', language: 'en', prompt: 'sample' },
])
  await run('speech', 'transcribe', [{ audio: 'AAH+/w==', ...extra }], {
    text: 'test',
    duration: 1.75,
    words: [{ word: 'test', start: 0, end: 1.7 }],
  })

for (const data of [
  null,
  [],
  {},
  'garbage',
  { embeddings: [[]] },
  { embeddings: [[1, 'oops']] },
  { embeddings: [[1]], usage: { promptTokens: -2, totalTokens: 1.5 } },
  { embeddings: [[0, 1]], model: 'fixture' },
])
  await run('embed', 'embed', [{ input: ['x'] }], data)
for (const input of [[], ['x'.repeat(32001)]]) await run('embed', 'embed', [{ input }], {})
await run('embed', 'embed', [{ input: ['x'] }], { code: 'broker.error.capacityPaused' }, 503)

for (const field of ['attempts', 'maxWords', 'maxLength', 'sentences'])
  for (const value of [0, 1.1, 1001, 1])
    await run('summary', 'summarize', [{ text: 'sample', [field]: value }], { summary: 'ok' })
for (const extra of [
  { text: '' },
  { text: 'x'.repeat(100001) },
  { format: 'html' },
  { focus: 'x'.repeat(2001) },
  { format: 'tldr', focus: 'data' },
])
  await run('summary', 'summarize', [{ text: 'test', ...extra }], { summary: 'short' })
for (const data of [null, {}, 'invalid', []])
  await run('summary', 'summarize', [{ text: 'example' }], data)
