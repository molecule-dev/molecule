const cases = {}
const url = { url: 'https://example.org/' }
const html = { html: '<main>text</main>', baseUrl: url.url }
const bad = [
  {},
  null,
  { url: 'ftp://example.org' },
  { url: '' },
  { url: 'x'.repeat(2049) },
  { html: '' },
  { ...url, ...html },
]
const data = [1, 0, 254, 255]
for (const kind of ['image', 'screenshots', 'web-content']) {
  const { createProvider } = await import('@molecule/api-' + kind + '-molecule')
  const rows = (cases[kind] = [])
  const success = { data: 'AQD+/w==', content: 'text', width: 15, height: 30 }
  async function check(method, args, status = 200, payload = success, apiKey = 'sample') {
    const settings = { apiKey, servicesUrl: 'https://broker.invalid/api///' }
    const provider = createProvider(settings)
    const calls = []
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    globalThis.fetch = async (url, options) => {
      calls.push([url, options.method, options.headers, JSON.parse(options.body)])
      return new Response(text, { status })
    }
    let outcome
    try {
      const result = await provider[method](
        ...args.map((item, i) => (kind === 'image' && i === 0 ? Buffer.from(item) : item)),
      )
      outcome = { result: Buffer.isBuffer(result) ? Array.from(result) : result }
    } catch (error) {
      outcome = { message: error.message, status: error.status, errorKey: error.errorKey }
    }
    rows.push({ args, settings, text, method, status, calls, outcome })
  }
  const [method, args] =
    kind === 'image'
      ? ['flip', [data]]
      : kind === 'screenshots'
        ? ['capture', [url]]
        : ['fetch', [url]]
  for (const status of [400, 401, 402, 413, 429, 500, 503])
    await check(method, args, status, { error: 'fixture', errorKey: 'test.key' })
  await check(method, args, 502, 'gateway')
  await check(method, args, 200, success, '')
  if (kind === 'image') {
    for (const [op, params] of Object.entries({
      transform: [[{ op: 'rotate', angle: 90 }, { op: 'flip' }]],
      resize: [{ width: 64 }],
      crop: [{ left: 10, top: 15 }],
      convert: ['webp', 80],
      thumbnail: [90],
      optimize: [],
      rotate: [{ angle: 90 }],
      flip: [],
      flop: [],
      getMetadata: [],
    }))
      await check(op, [data, ...params])
    for (const params of [
      [[], [{}]],
      [data, []],
      [data, Array(7).fill({})],
    ])
      await check('transform', params)
  } else {
    for (const source of bad) await check(method, [source])
    await check(method, [url, null])
    if (kind === 'screenshots') {
      await check('captureWithMeta', [
        html,
        {
          width: 1250,
          height: 16,
          scale: 1,
          fullPage: true,
          quality: 90,
          delayMs: 100,
          format: 'jpeg',
        },
      ])
      await check('capture', [url])
      for (const option of [
        { width: 15 },
        { height: 3841 },
        { scale: 0 },
        { quality: 101 },
        { delayMs: 5001 },
        { fullPage: 'yes' },
        { fullPage: true },
        { format: 'webp' },
        { width: 3500, height: 3500, scale: 2 },
      ])
        await check(method, [url, option])
    } else {
      await check('extract', [
        html,
        { mode: 'raw', format: 'markdown', includeLinks: true, settleMs: 5000, unknown: true },
      ])
      await check('fetch', [url, { mode: 'browser', format: 'text', includeLinks: false }])
      await check('fetch', [html])
      await check('extract', [url])
      await check('extract', [{ ...html, baseUrl: 'ftp://example.org' }])
      await check('fetch', [url], 200, {})
      for (const option of [
        { mode: 'bad' },
        { format: 'bad' },
        { includeLinks: 1 },
        { settleMs: -1 },
      ])
        await check(method, [url, option])
    }
  }
}
console.log(JSON.stringify(cases))
