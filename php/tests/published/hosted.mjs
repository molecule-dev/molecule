const out = {}
const q = {
  questions: { yes: { question: 'Proceed?' } },
  state: 'pending',
  minConfidence: 0,
  images: [],
  extra: true,
}
const text = { input: 'Hello', speed: 1.5, responseFormat: 'mp3', extra: 'ignore' }
const img = {
  prompt: 'A lake',
  quality: 'low',
  size: '1024x1024',
  model: 'gpt-image-1',
  n: 1,
  extra: 4,
}
const summary = {
  text: 'Example',
  attempts: 2,
  format: 'tldr',
  maxWords: 50,
  focus: 'subject',
  sentences: 2,
  maxLength: 100,
  extra: 'ignored',
}
const fixtures = {
  'ai-summarization': [
    ['summarize', [summary], { summary: 'Shorter', attempts: 1 }],
    ['summarize', [summary], []],
    ['summarize', [summary], { missing: true }],
    ...[
      { text: '' },
      { text: 'a'.repeat(100001) },
      { maxWords: 501 },
      { maxLength: 0 },
      { attempts: 6 },
      { sentences: 1.2 },
      { focus: 'x'.repeat(2001) },
      { format: 'plain' },
    ].map((opts) => ['summarize', [{ ...summary, ...opts }]]),
  ],
  'web-search': [
    [
      'search',
      ['Lake', { count: 0, searchLang: 'en', country: 'US', ignore: 1 }],
      { results: [{ title: 'Lake', url: 'https://example.org' }] },
    ],
    ['search', ['🐢'.repeat(201)]],
    ['search', ['second'], { results: [] }],
  ],
  'ai-decisions': [
    ['decide', [q], { answers: { yes: { value: true, confidence: 0.95 } } }],
    ['decide', [{ questions: {} }]],
    [
      'decide',
      [
        {
          ...q,
          questions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => ['k' + i, {}])),
        },
      ],
    ],
    ['decide', [{ ...q, state: 'x'.repeat(100001) }]],
  ],
  'ai-speech': [
    ['synthesize', [text], { audio: 'AAECA/8=', contentType: 'audio/mpeg' }],
    [
      'synthesize',
      [{ input: 'Sample', voice: 'custom', model: 'custom' }],
      { audio: 'YQ==', contentType: 'audio/aac' },
    ],
    [
      'transcribe',
      [{ audio: 'AAECA/8=', filename: 'sample.mp3', model: 'test', prompt: 'abc', language: 'en' }],
      { text: 'Example' },
    ],
    ['transcribe', [{ audio: 'oversize' }]],
  ],
  'ai-image-generation': [
    [
      'generate',
      [img],
      {
        model: 'gpt-image-1',
        images: [
          { base64: 'YWJj', seed: 0, revisedPrompt: 'Lake', url: 'private' },
          { base64: 'ZGVm' },
        ],
      },
    ],
    ['generate', [img], {}],
    ...[
      { prompt: ' ' },
      { prompt: 'x'.repeat(2001) },
      { n: 0 },
      { n: 5 },
      { quality: 'auto' },
      { size: '128x128' },
      { model: 'bad' },
    ].map((opts) => ['generate', [{ ...img, ...opts }]]),
  ],
}
for (const [kind, fixturesForKind] of Object.entries(fixtures)) {
  const { createProvider } = await import('@molecule/api-' + kind + '-molecule')
  const config = { apiKey: 'fixture', defaultVoice: 'voice', defaultTTSModel: 'test' }
  const cases = []
  for (const [method, args, data, status = 200] of [
    ...fixturesForKind,
    ...[400, 401, 402, 413, 429, 500, 503].map((s) => [
      fixturesForKind[0][0],
      fixturesForKind[0][1],
      { error: 'test', errorKey: 'example', code: 'broker.error.rateLimited' },
      s,
    ]),
  ]) {
    const c = { method, args, data, status }
    globalThis.fetch = async (url, opts) => {
      c.url = String(url)
      c.body = JSON.parse(opts.body)
      c.authorization = opts.headers.authorization
      return Response.json(data, { status, headers: { 'Retry-After': '2.4' } })
    }
    const params = structuredClone(args)
    if (method === 'transcribe')
      params[0].audio =
        params[0].audio === 'oversize'
          ? new Uint8Array(12582913)
          : Buffer.from(params[0].audio, 'base64')
    const p = createProvider(config)
    try {
      c.result = await p[method](...params)
      if (method === 'synthesize') c.result.audio = Buffer.from(c.result.audio).toString('base64')
    } catch (e) {
      c.error = e.message
      c.code = e.status
      c.key = e.errorKey
      c.retry = e.retryAfterSeconds
    }
    cases.push(c)
  }
  out[kind] = { config, cases }
}
console.log(JSON.stringify(out))
