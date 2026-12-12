import * as openai from '@molecule/api-ai-embeddings-openai'
import * as gemini from '@molecule/api-ai-embeddings-gemini'
const rows = []
for (const [vendor, api] of Object.entries({ openai, gemini })) {
  const google = vendor === 'gemini'
  const baseUrl = 'https://vendor.example/path///'
  async function run(config = {}, params = { input: ['one'] }, mode = 'embed', responses = []) {
    const options = { baseUrl, apiKey: 'fixture', ...config }
    const reqs = [],
      steps = [],
      outcome = {}
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      reqs.push({ url, method: init.method, headers: init.headers, body, redirect: init.redirect })
      const size = google ? body.requests.length : body.input.length
      const normal = google
        ? {
            embeddings: Array.from({ length: size }, (_, i) => ({ values: [i, 2.4, -5] })),
            usageMetadata: { promptTokenCount: 2 },
          }
        : {
            data: Array.from({ length: size }, (_, index) => ({
              index,
              embedding: [index, 2.4, -5],
            })).reverse(),
            model: 'vendormodel',
            usage: { prompt_tokens: 2, total_tokens: 3 },
          }
      let [status = 200, payload = normal] = responses[steps.length] ?? []
      let text = typeof payload === 'string' ? payload : JSON.stringify(payload)
      steps.push({ status, text })
      if (status === 0) throw Error('offline')
      return new Response(text, { status, headers: { 'retry-after': '0' } })
    }
    try {
      const provider = api.createProvider(options)
      if (mode === 'content')
        outcome.value = await provider.embedContent({
          inputs: [
            {
              text: ' <|image|> label <|audio|> <|video|>',
              image: { mimeType: 'image/png', data: new Uint8Array([0, 2, 255]) },
              audio: { mimeType: 'audio/mp3', data: 'gs://bucket/track' },
              video: { mimeType: 'video/mp4', data: 'gs://bucket/movie' },
            },
          ],
        })
      else if (mode === 'emptyContent')
        outcome.value = await provider.embedContent({ inputs: [{ text: '<|image|>' }] })
      else outcome.value = await provider[mode](mode === 'embed' ? params : params.input)
    } catch (e) {
      Object.assign(outcome, { error: e.message, status: e.status, code: e.code })
    }
    rows.push({ vendor, options, params, mode, steps, reqs, outcome })
  }
  await run()
  await run({ apiKey: '' }, { input: [] })
  await run({
    apiKey: '',
    baseUrl: google ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.openai.com',
  })
  for (const baseUrl of [
    'ftp://bad',
    'https://a:b@vendor.example',
    'https://vendor.example?a=b',
    'https://vendor.example#bad',
    'not-url',
  ])
    await run({ baseUrl })
  for (const maxBatchSize of [0, 1, 2, 3, 7])
    await run(
      { maxBatchSize, apiKey: '', dimensions: 128, baseUrl: 'https://vendor.example/v1/' },
      { input: ['one', 'two', 'three', 'four', 'five'], model: 'a/b c' },
    )
  for (const dimensions of [0, 127, 128, 3072, 3073])
    await run({ defaultModel: 'other', dimensions: 256 }, { input: ['a'], dimensions })
  await run({}, { input: 'test' }, 'embedQuery')
  await run({}, { input: ['one', 'two'] }, 'embedDocuments')
  for (const status of [0, 302, 400, 401, 404, 429, 500, 502, 503, 529])
    await run(
      {},
      undefined,
      'embed',
      Array(4).fill([status, { error: { status: 'UNAVAILABLE', message: 'untrusted' } }]),
    )
  await run({}, undefined, 'embed', [
    [429, {}],
    [503, {}],
  ])
  for (const bad of [
    '{',
    'null',
    '[]',
    {},
    { error: { status: 'UNKNOWN' } },
    google ? { embeddings: [null] } : { data: [null] },
  ])
    await run({}, undefined, 'embed', [[200, bad]])
  for (const vector of [[], [1, null], ['3'], null, {}, [0]])
    await run({}, undefined, 'embed', [
      [
        200,
        google
          ? { embeddings: [{ values: vector }], usageMetadata: { promptTokenCount: -1 } }
          : {
              data: [{ index: 0, embedding: vector }],
              usage: { prompt_tokens: -1, total_tokens: '2' },
              model: 42,
            },
      ],
    ])
  if (!google) {
    for (const index of [-1, 1, 0.5, '0', null, 0])
      await run({}, undefined, 'embed', [
        [
          200,
          {
            data: [
              { index: 0, embedding: [1] },
              { index, embedding: [2] },
            ],
          },
        ],
      ])
  } else {
    for (const task of [
      'search',
      'question-answering',
      'fact-checking',
      'code-retrieval',
      'classification',
      'clustering',
      'similarity',
    ])
      for (const inputType of ['document', 'query'])
        await run(
          {},
          { input: ['hello', 'title: t', 'task: x', 'title:x', 'Καλημέρα'], task, inputType },
        )
    await run({ applyPrefixes: false }, { input: 'test' }, 'embedQuery')
    await run({ task: 'classification' }, undefined, 'content')
    await run({}, undefined, 'emptyContent')
    await run({}, undefined, 'embed', [[403, { error: { status: 'BAD_CODE' } }]])
  }
}
console.log(JSON.stringify(rows))
