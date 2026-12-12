const out = {}
const url = { url: 'https://example.org/' },
  html = { html: '<p>Hi</p>', baseUrl: url.url },
  doc = { data: 'AAECA/8=' },
  img = { ...doc, mimeType: 'image/png' }
const fixtures = {
  'web-content': [
    [
      'fetch',
      [url, { mode: 'browser', format: 'text', includeLinks: false, settleMs: 20, other: true }],
      { content: 'ok' },
    ],
    ['extract', [html], { content: 'Hi', links: [] }],
    ['fetch', [html]],
    ['extract', [url]],
    ['extract', [{ ...html, baseUrl: 'invalid' }]],
    ['fetch', [url], { missing: true }],
    ...[{ mode: 'fast' }, { includeLinks: 1 }, { format: 'html' }, { settleMs: 5001 }].map((o) => [
      'fetch',
      [url, o],
    ]),
  ],
  screenshots: [
    [
      'captureWithMeta',
      [url, { width: 400, scale: 1.5, fullPage: true }],
      { data: 'AAECA/8=', width: 600 },
    ],
    ['capture', [html, { format: 'jpeg', delayMs: 1, quality: 50 }], { data: 'AAECA/8=' }],
    ...[{ html: '', url: 'x' }, { url: 'ftp://example.com' }, { html: '' }, { url: '' }, {}].map(
      (s) => ['capture', [s]],
    ),
    ...[
      { width: 5 },
      { height: 4000 },
      { fullPage: true },
      { scale: 4 },
      { format: 'jpg' },
      { quality: 101 },
      { delayMs: -1 },
      { fullPage: 1 },
    ].map((o) => ['capture', [url, o]]),
  ],
  'document-text': [
    [
      'extract',
      [
        { ...doc, password: 'example' },
        { includePages: false, maxPages: 5, extra: true },
      ],
      { text: 'ok', pageCount: 2 },
    ],
    ['extract', [doc], { text: 'ok', pageCount: 1 }],
    ['extract', [doc], []],
    ['extract', [doc], { text: 'ok' }],
    ...[
      { data: '' },
      { data: 'oversize' },
      { ...doc, password: '' },
      { ...doc, password: 'x'.repeat(257) },
    ].map((d) => ['extract', [d]]),
    ...[{ includePages: 2 }, { maxPages: 501 }, { maxPages: 1.2 }].map((o) => [
      'extract',
      [doc, o],
    ]),
  ],
  ocr: [
    ['recognize', [img, { language: 'ja' }], { text: 'ok', pages: [{ text: 'ok' }] }],
    ['recognize', [img], { text: '', pages: [] }],
    ['recognize', [img], { text: 'bad' }],
    ['recognize', [img], []],
    ['recognize', [{ ...img, data: 'oversize' }]],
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
    if (params[0].data !== undefined)
      params[0].data =
        params[0].data === 'oversize'
          ? Buffer.alloc(8388609)
          : Buffer.from(params[0].data, 'base64')
    const p = createProvider(config)
    try {
      c.result = await p[method](...params)
      if (method === 'capture') c.result = c.result.toString('base64')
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
