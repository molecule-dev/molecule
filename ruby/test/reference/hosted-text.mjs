const cases = {}
const data = [1, 0, 254, 255]
const text = { text: 'hello' }
const types = {
  ocr: [
    'recognize',
    [
      [
        { data, mimeType: 'image/png' },
        { language: 'en', ignored: 1 },
      ],
      [{ data: [], mimeType: 'image/jpeg' }],
    ],
    { text: 'ok', pages: [] },
  ],
  'document-text': [
    'extract',
    [
      [{ data }],
      [
        { data, password: 'sample' },
        { maxPages: 500, includePages: false, ignored: true },
      ],
      [null],
      [{}],
      [{ data: [] }],
      [{ data, password: '' }],
      [{ data, password: 'x'.repeat(257) }],
      [{ data }, null],
      [{ data }, { maxPages: 501 }],
      [{ data }, { includePages: 1 }],
    ],
    { text: 'ok', pageCount: 1 },
  ],
  'ai-summarization': [
    'summarize',
    [
      [text],
      [
        {
          ...text,
          format: 'bullets',
          model: 'ignored',
          maxWords: 500,
          maxLength: 1000,
          attempts: 5,
          sentences: 10,
          focus: 'detail',
        },
      ],
      ...[
        { text: '' },
        { text: '🌳'.repeat(50001) },
        { format: 'html' },
        { focus: 1 },
        { maxWords: 501 },
        { attempts: 0 },
        { sentences: 2.5 },
        { maxLength: 1001 },
      ].map((o) => [{ ...text, ...o }]),
    ],
    { summary: 'ok' },
  ],
  'ai-embeddings': [
    'embed',
    [
      [{ input: 'hello' }],
      [{ input: [] }],
      [{ input: ['', '', 'word'], model: 'override', dimensions: 3 }],
      [{ input: Array(257).fill('example') }],
      [{ input: ['short', 'x'.repeat(32001)] }],
      [{ input: Array(13).fill('x'.repeat(32000)) }],
    ],
    'vectors',
  ],
}
for (const [kind, [method, inputs, result]] of Object.entries(types)) {
  const { createProvider } = await import('@molecule/api-' + kind + '-molecule')
  const rows = (cases[kind] = [])
  async function check(args, status = 200, payload = result, apiKey = 'sample', op = method) {
    const settings = {
      apiKey,
      servicesUrl: 'https://broker.invalid/api///',
      dimensions: 2,
      defaultModel: 'test',
    }
    const provider = createProvider(settings)
    const calls = [],
      responses = []
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body)
      calls.push([url, options.method, options.headers, body, options.redirect])
      const value =
        payload === 'vectors'
          ? {
              embeddings: body.input.map((_, i) => [i, 0.25]),
              usage: { promptTokens: 11, totalTokens: 13 },
              model: 'actual',
            }
          : payload
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      responses.push(text)
      return new Response(text, { status, headers: { 'retry-after': '1.4' } })
    }
    let outcome
    try {
      const actual = args.map((item) =>
        item?.data ? { ...item, data: Uint8Array.from(item.data) } : item,
      )
      outcome = { result: await provider[op](...actual) }
    } catch (e) {
      outcome = {
        message: e.message,
        status: e.status,
        errorKey: e.errorKey,
        retryAfterSeconds: e.retryAfterSeconds,
      }
    }
    rows.push({ args, settings, responses, method: op, status, calls, outcome })
  }
  for (const args of inputs) await check(args)
  for (const status of [400, 401, 402, 413, 429, 500, 503])
    await check(inputs[0], status, {
      error: 'private upstream message',
      errorKey: 'unknown',
      code: 'broker.error.rateLimited',
    })
  for (const errorKey of [
    'broker.error.capacityPaused',
    'hostedServices.error.allowance',
    'unrecognized',
  ])
    await check(inputs[0], 429, { errorKey })
  await check(inputs[0], 502, 'gateway')
  await check(inputs[0], 401, { errorKey: 'broker.error.disabled', message: 'x'.repeat(8200) })
  for (const bad of ['gateway', [], {}]) await check(inputs[0], 200, bad)
  await check(inputs[0], 200, result, '')
  if (method === 'embed') {
    await check(['hello'], 200, result, 'sample', 'embedQuery')
    await check([['one', 'two']], 200, result, 'sample', 'embedDocuments')
    for (const embeddings of [[[]], [[null]], [], [[1]]])
      await check(inputs[0], 200, { embeddings, usage: { promptTokens: -1, totalTokens: 2.5 } })
  }
}
console.log(JSON.stringify(cases))
