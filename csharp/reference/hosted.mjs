const rows = []
import * as imageApi from '@molecule/api-image'
const media = { data: 'AQID', width: 10, height: 20 }
const probe = { url: 'https://example.org', expectText: 'ready', unknown: true }
const fixtures = {
  uptime: [
    ['probe', probe, { status: 'operational', checkedAt: 'now' }],
    ['probe', probe],
    ['probe', { url: 'wrong' }],
    [
      'scheduleMonitor',
      { ...probe, id: 'monitor', alertPush: true, paused: false, intervalSeconds: 90 },
      { monitor: { id: 'monitor' } },
    ],
    ['scheduleMonitor', { ...probe, intervalSeconds: 1 }],
    ['scheduleMonitor', { ...probe, intervalSeconds: 60 }],
    ['listMonitors', {}, { monitors: [{ id: 'one' }] }],
    ['listMonitors', {}],
    ['monitorHistory', { id: 'demo' }, { checks: [] }],
    ['monitorHistory', { id: 'demo', limit: 501 }],
    ['monitorHistory', { id: '' }],
    ['removeMonitor', { id: 'demo' }, { removed: true, id: 'demo' }],
    ['removeMonitor', { id: '' }],
  ],

  'ai-embeddings': [
    [
      'embed',
      { input: 'abc', model: 'custom', dimensions: 2 },
      { embeddings: [[1, 2]], model: 'actual', usage: { promptTokens: 2, totalTokens: 4 } },
    ],
    ['embed', { input: [] }],
    [
      'embed',
      { input: ['ab', 'cd'] },
      { embeddings: [[1], [2]], usage: { promptTokens: -2, totalTokens: 0.2 } },
    ],
    ['embed', { input: 'a'.repeat(32001) }],
    ['embed', { input: 'ab' }, { embeddings: [[]] }],
    ['embed', { input: 'abc' }, { embeddings: [['x']] }],
    [
      'embed',
      { input: Array(512).fill('test') },
      { embeddings: Array(256).fill([0.75]), usage: { promptTokens: 15, totalTokens: 16 } },
    ],
  ],
  ocr: [
    [
      'recognize',
      { data: 'AQI=', mimeType: 'image/png', options: { language: 'en' } },
      { text: 'hello', pages: [] },
    ],
    ['recognize', { data: 'AQI=', mimeType: 'image/jpeg' }],
  ],
  'document-text': [
    [
      'extract',
      { data: 'AQI=', password: 'example', options: { maxPages: 3, includePages: false } },
      { text: 'hello', pageCount: 2 },
    ],
    ...[
      { data: '' },
      { data: 'AQI=' },
      { data: 'AQI=', password: '' },
      { data: 'AQI=', options: { maxPages: 0 } },
      { data: 'AQI=', options: { includePages: 0 } },
    ].map((arg) => ['extract', arg]),
  ],
  'ai-summarization': [
    [
      'summarize',
      {
        text: 'hello',
        format: 'bullets',
        maxWords: 34,
        focus: 'word',
        sentences: 3,
        attempts: 2,
        extra: true,
      },
      { summary: 'hello' },
    ],
    ...[
      {},
      { text: '' },
      ...['format', 'maxWords', 'maxLength', 'sentences', 'attempts', 'focus'].map((key) => ({
        text: 'hello',
        [key]: 9999,
      })),
    ].map((arg) => ['summarize', arg]),
  ],

  'web-content': [
    [
      'fetch',
      {
        source: { url: 'https://test.example' },
        options: {
          mode: 'browser',
          format: 'markdown',
          settleMs: 1,
          includeLinks: true,
          unknown: 1,
        },
      },
      { content: 'hello' },
    ],
    [
      'extract',
      { source: { html: '<b>hi</b>', baseUrl: 'https://test.example' } },
      { content: 'hi' },
    ],
    ['extract', { source: { url: 'https://test.example' } }],
    ['extract', { source: { html: 'abc', baseUrl: 'invalid' } }],
    ['fetch', { source: { url: 'https://test.example' } }, {}],
    ...[{ mode: 'other' }, { format: 'html' }, { settleMs: 5001 }, { includeLinks: 1 }].map(
      (options) => ['fetch', { source: { url: 'https://test.example' }, options }],
    ),
  ],
  image: [
    ['transform', { ops: [{ op: 'flip' }] }, media],
    ['transform', { ops: [] }],
    ['transform', { ops: Array(7).fill({ op: 'flip' }) }],
    ...[
      'flip',
      'flop',
      'resize',
      'crop',
      'thumbnail',
      'convert',
      'optimize',
      'rotate',
      'getMetadata',
    ].map((op) => [op, { options: { width: 10, height: 20 } }, media]),
  ],
  screenshots: [
    ['capture', { source: { html: '<p>test</p>' } }, media],
    [
      'captureWithMeta',
      {
        source: { url: 'https://test.example' },
        options: { width: 300, height: 200, format: 'png' },
      },
      media,
    ],
    ...[
      {},
      { url: 'a' },
      { url: '' },
      { url: 'file:///tmp/' },
      { html: '' },
      { url: 'https://a', html: 'b' },
    ].map((source) => ['capture', { source }]),
    ...[
      { scale: 0 },
      { fullPage: true },
      { width: 15 },
      { height: 3841 },
      { quality: 101 },
      { delayMs: 5500 },
      { format: 'gif' },
      { fullPage: 'yes' },
    ].map((options) => ['capture', { source: { html: 'ok' }, options }]),
  ],
  'ai-decisions': [
    [
      'decide',
      {
        state: 'example',
        minConfidence: 0,
        questions: { a: { type: 'yesNo', instructions: 'choose' } },
        model: 'omit',
      },
      { answers: { a: { answer: true } } },
    ],
    ['decide', { questions: {} }],
    ['decide', { questions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, {}])) }],
  ],
  'ai-speech': [
    ['synthesize', { input: 'hello' }, { audio: 'AQID', contentType: 'audio/wav' }],
    ['transcribe', { audio: 'AQID', language: 'en', filename: 'audio.wav' }, { text: 'hello' }],
  ],
  'web-search': [
    [
      'search',
      { query: 'local', count: 3, country: 'nz', searchLang: 'en', extra: true },
      { results: [] },
    ],
    ['search', { query: 'x'.repeat(401) }],
  ],
  geolocation: [
    ['geocode', { address: 'Main St' }, [{ lat: 1, lng: 2 }]],
    ['reverseGeocode', { lat: 10, lng: -90 }, []],
    ['geocode', { address: ' ' }],
    ['geocode', { address: 'x'.repeat(301) }],
    ['reverseGeocode', { lat: 91, lng: 0 }],
    ['reverseGeocode', { lat: 0, lng: -181 }],
  ],
  'ai-image-generation': [
    [
      'generate',
      {
        prompt: 'rain',
        n: 1,
        model: 'gpt-image-1',
        size: '1024x1024',
        quality: 'low',
        extra: true,
      },
      { images: [{ url: 'temp', base64: 'AQID', seed: 0, revisedPrompt: 'shower' }] },
    ],
    ['generate', { prompt: 'sky' }, {}],
    ['generate', { prompt: '' }],
    ['generate', { prompt: 'a'.repeat(2001) }],
    ...['n', 'size', 'quality', 'model'].map((key) => ['generate', { prompt: 'ok', [key]: 'bad' }]),
  ],
}
for (const [service, cases] of Object.entries(fixtures)) {
  const { createProvider } = await import('@molecule/api-' + service + '-molecule')
  async function run([operation, args, reply], status = 200, apiKey = 'contract') {
    const requests = []
    const text =
      status === 200
        ? JSON.stringify(reply ?? {})
        : status === 502
          ? 'bad gateway'
          : JSON.stringify({ error: 'failed', errorKey: 'test.error' })
    globalThis.fetch = async (url, options) => {
      requests.push({
        url,
        method: options.method,
        authorization: options.headers.authorization,
        contentType: options.headers['content-type'],
        body: JSON.parse(options.body),
      })
      return new Response(text, { status, headers: status === 429 ? { 'retry-after': '3.2' } : {} })
    }
    let outcome
    try {
      const provider = createProvider({ servicesUrl: 'https://m.example/services///', apiKey })
      if (service === 'image') imageApi.setProvider(provider)
      const input =
        service === 'uptime' && ['removeMonitor', 'monitorHistory'].includes(operation)
          ? [args.id, args.limit]
          : ['document-text', 'ocr'].includes(service)
            ? [{ ...args, data: Buffer.from(args.data, 'base64') }, args.options]
            : ['screenshots', 'web-content'].includes(service)
              ? [args.source, args.options]
              : service === 'image'
                ? [
                    Buffer.from([1, 2]),
                    ...(operation === 'convert'
                      ? ['jpeg', 65]
                      : operation === 'thumbnail'
                        ? [64]
                        : [args.ops ?? args.options]),
                  ]
                : operation === 'search'
                  ? [args.query, args]
                  : operation === 'geocode'
                    ? [args.address]
                    : operation === 'reverseGeocode'
                      ? [args.lat, args.lng]
                      : operation === 'transcribe'
                        ? [{ ...args, audio: Buffer.from(args.audio, 'base64') }]
                        : [args]
      const result = await (service === 'image' && operation !== 'transform' ? imageApi : provider)[
        operation
      ](...input)
      if (operation === 'synthesize') result.audio = Buffer.from(result.audio).toString('base64')
      outcome = { result: Buffer.isBuffer(result) ? result.toString('base64') : result }
    } catch (e) {
      if (!e.status) throw e
      outcome = {
        error: e.message,
        errorKey: e.errorKey,
        status: e.status,
        retryAfterSeconds: e.retryAfterSeconds,
      }
    }
    rows.push({ service, operation, args, text, status, apiKey, requests, outcome })
  }
  for (const test of cases) await run(test)
  for (const code of [401, 402, 403, 413, 429, 502, 503]) await run(cases[0], code)
  await run(cases[0], 200, '')
}
process.stdout.write(JSON.stringify(rows))
