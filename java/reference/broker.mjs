import { createProvider as geo } from '@molecule/api-geolocation-molecule'
import { createProvider as decide } from '@molecule/api-ai-decisions-molecule'
import { createProvider as search } from '@molecule/api-web-search-molecule'
import { createProvider as push } from '@molecule/api-push-notifications-molecule'
import { createProvider as content } from '@molecule/api-web-content-molecule'
import { createProvider as images } from '@molecule/api-ai-image-generation-molecule'
import { createProvider as speech } from '@molecule/api-ai-speech-molecule'
import { createProvider as embed } from '@molecule/api-ai-embeddings-molecule'
import { createProvider as summary } from '@molecule/api-ai-summarization-molecule'
import { createProvider as ocr } from '@molecule/api-ocr-molecule'
import { createProvider as pdf } from '@molecule/api-document-text-molecule'
import { createProvider as render } from '@molecule/api-pdf-molecule'
import { createProvider as transform } from '@molecule/api-image-molecule'
import { createProvider as screen } from '@molecule/api-screenshots-molecule'
import { createProvider as uptime } from '@molecule/api-uptime-molecule'
const factories = {
  uptime,
  screen,
  render,
  transform,
  ocr,
  pdf,
  summary,
  embed,
  speech,
  content,
  images,
  geo,
  decide,
  search,
  push,
}
const sub = { endpoint: 'https://example.invalid/send', keys: { auth: 'a', p256dh: 'key' } }
const input = {
  state: 'sample',
  questions: { q: { type: 'yesNo', instructions: 'Visible?' } },
  model: 'omit',
  minConfidence: 0,
  images: [],
}
const cases = {
  uptime: [
    'probe',
    [{ url: 'https://example.invalid', expectStatus: 201, method: 'HEAD' }],
    {
      status: 'operational',
      checkedAt: 'now',
      url: 'https://example.invalid',
      method: 'HEAD',
      httpStatus: 201,
      latencyMs: 12,
    },
  ],
  screen: [
    'captureWithMeta',
    [
      { url: 'https://example.invalid' },
      { width: 1024, height: 768, format: 'jpeg', quality: 90, delayMs: 100, scale: 1.5 },
    ],
    { data: 'BAUG', mimeType: 'image/jpeg', width: 1536, height: 1152, bytes: 3 },
  ],
  render: [
    'render',
    ['<h1>Title</h1>', { format: 'A4', margin: { left: '1cm' }, landscape: true }],
    { data: 'BAUG', mimeType: 'application/pdf', pageCount: 1, bytes: 3 },
  ],
  transform: [
    'transform',
    ['AQID', [{ op: 'flip' }, { op: 'rotate', angle: 90 }]],
    { data: 'BAUG', mimeType: 'image/png', width: 10, height: 20, format: 'png', bytes: 3 },
  ],
  ocr: [
    'recognize',
    [{ data: 'AQID', mimeType: 'image/png' }, { language: 'en' }],
    { text: 'one', pages: [{ pageNumber: 1, text: 'one', confidence: 0.91 }] },
  ],
  pdf: [
    'extractPdf',
    [
      { data: 'AQID', password: 'example' },
      { maxPages: 3, includePages: false },
    ],
    {
      text: 'OK',
      pages: [{ pageNumber: 1, text: 'OK' }],
      truncated: false,
      pagesOmitted: 0,
      pageCount: 1,
      info: { title: 'Title' },
    },
  ],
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
    else if (method === 'capture') result = (await provider.capture(...args)).toString('base64')
    else if (method === 'extractPdf' || method === 'recognize')
      result = await provider[method === 'extractPdf' ? 'extract' : method](
        { ...args[0], data: Buffer.from(args[0].data, 'base64') },
        args[1],
      )
    else if (id === 'transform' || id === 'render') {
      const bytes = (v) => Buffer.from(v, 'base64')
      const params =
        method === 'merge'
          ? [args[0].map(bytes)]
          : id === 'transform' || method === 'addWatermark'
            ? [bytes(args[0]), ...args.slice(1)]
            : args
      const value = await provider[method](...params)
      result = Buffer.isBuffer(value) ? value.toString('base64') : value
    } else if (method === 'transcribe')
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

for (const args of [
  [{ data: '' }],
  [{ data: 'AQID', password: '' }],
  [{ data: 'AQID', password: 'a'.repeat(257) }],
  [{ data: 'AQID' }, { maxPages: 0 }],
  [{ data: 'AQID' }, { maxPages: 501 }],
  [{ data: 'AQID' }, {}],
  [{ data: 'AQID' }, { includePages: true }],
])
  await run('pdf', 'extractPdf', args, cases.pdf[2])
for (const id of ['pdf', 'ocr'])
  for (const data of [null, [], {}, 'invalid', { text: 'ok' }])
    await run(id, cases[id][0], cases[id][1], data)

for (const [method, ...args] of [
  ['resize', { width: 10, withoutEnlargement: false }],
  ['crop', { left: 2, top: 2, width: 10, height: 20 }],
  ['convert', 'png', 0],
  ['convert', 'webp'],
  ['rotate', { angle: 90 }],
  ['flip'],
  ['flop'],
  ['optimize'],
  ['optimize', { stripMetadata: true }],
  ['thumbnail', 120],
  ['getMetadata'],
  ['transform', []],
  ['transform', Array(7).fill({ op: 'flip' })],
])
  await run('transform', method, ['AQID', ...args], cases.transform[2])
await run('transform', 'flip', [''], {})
for (const [method, ...args] of [
  ['fromHTML', '<p>Text</p>'],
  ['render', ''],
  ['fromTemplate', 'test'],
  ['merge', ['AQID', 'BAUG']],
  ['merge', []],
  ['merge', ['']],
  ['merge', Array(21).fill('AQID')],
  ['addWatermark', 'AQID', 'Hello', { fontSize: 12, opacity: 0.2 }],
  ['addWatermark', 'AQID', '  '],
  ['addWatermark', '', 'test'],
  ['addWatermark', 'AQID', 'x'.repeat(201)],
])
  await run('render', method, args, cases.render[2])

for (const source of [
  {},
  { url: 'url', html: 'hi' },
  { url: 'bad' },
  { url: '' },
  { url: 'x'.repeat(2049) },
  { html: '' },
  { html: 'hi' },
])
  await run('screen', 'capture', [source], cases.screen[2])
for (const options of [
  { width: 15 },
  { height: 3841 },
  { fullPage: true },
  { width: 1250, fullPage: true },
  { scale: 4 },
  { scale: 0.9 },
  { width: 3840, height: 3840, scale: 2 },
  { quality: 0 },
  { quality: 101 },
  { delayMs: 5001 },
  { delayMs: -1 },
  { format: 'png' },
])
  await run('screen', 'capture', [{ html: 'hello' }, options], cases.screen[2])

for (const intervalSeconds of [0, 59, 60, 65.4, 86400, 86401])
  await run(
    'uptime',
    'scheduleMonitor',
    [{ id: 'm', url: 'https://example.invalid', intervalSeconds, alertPush: null, paused: false }],
    { monitor: { id: 'm' } },
  )
await run(
  'uptime',
  'scheduleMonitor',
  [{ url: 'https://example.invalid', intervalSeconds: 120 }],
  {},
)
for (const opt of [{}, { url: 'bad' }, { url: 'https://example.invalid', method: 'DELETE' }])
  await run('uptime', 'probe', [opt], {})
for (const args of [[''], ['m'], ['m', 0], ['m', 500], ['m', 501], ['m', 2.5]])
  await run('uptime', 'monitorHistory', args, { monitor: { id: 'm' }, checks: [] })
for (const data of [{}, { monitors: [{ id: 'one' }, { id: 'two' }] }])
  await run('uptime', 'listMonitors', [], data)
for (const id of ['', 'one']) await run('uptime', 'removeMonitor', [id], { id, removed: true })
