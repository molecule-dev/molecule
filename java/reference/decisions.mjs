const rows = {}
const questions = {
  path: { type: 'choice', instructions: 'choose', criteria: { start: 'first', stop: 'last' } },
  quality: { type: 'score', instructions: 'judge', criteria: ['no', 'maybe', 'yes'] },
  match: { type: 'yesNo', instructions: 'test', criteria: { yes: 'ok', no: 'no' } },
}
const input = { state: { text: 'sample' }, questions }
const answers = {
  path: { choice: 'start', probabilities: { start: 0.25, stop: 0.75 } },
  quality: { probabilities: { 0: 0.25, 1: 0.25, 2: 0.5 } },
  match: { noul: 0.4 },
}
const normal = { answers, model: 'fixture', usage: { input_tokens: 2, output_tokens: 1 } }
let requests, statuses, response
globalThis.fetch = async (url, options) => {
  const { body, method, headers } = options
  requests.push({ url, method, headers, body: JSON.parse(body) })
  const status = statuses.shift() ?? 200
  return new Response(typeof response === 'string' ? response : JSON.stringify(response), {
    status,
    headers: { 'retry-after': '0.001' },
  })
}
for (const name of ['jeff', 'kev', 'laya', 'jev', 'intern-decision', 'liquid-d1']) {
  delete process.env.LIQUID_DECISIONS_URL
  const pkg = await import('@molecule/api-ai-decisions-' + name)
  rows[name] = []
  const run = async (spec, reply = normal, codes = [], config = {}) => {
    requests = []
    statuses = [...codes]
    response = reply
    const row = { spec, reply, codes, config, requests }
    try {
      const provider = pkg.createProvider({
        apiKey: 'example',
        baseUrl: 'https://test.invalid///',
        headers: () => ({ 'x-example': 'ok' }),
        ...config,
      })
      row.value = await provider.decide(spec)
    } catch (e) {
      row.error = e.message
      if (e.status) row.status = e.status
    }
    rows[name].push(row)
  }
  for (const spec of [
    {},
    { state: 'x' },
    input,
    { ...input, model: 'custom', minConfidence: 0.7 },
    { ...input, questions: { match: { type: 'yesNo', instructions: 'ok' } } },
    { ...input, questions: { bad: { type: 'other' } } },
    { ...input, questions: { path: { ...questions.path, criteria: {} } } },
    { ...input, questions: { quality: { ...questions.quality, criteria: ['a'] } } },
    {
      ...input,
      questions: { quality: { ...questions.quality, criteria: Array(11).fill('test') } },
    },
  ])
    await run(spec)
  for (const mimeType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    for (const n of [1, 4, 5])
      await run({ ...input, images: Array(n).fill({ data: 'YWJj', mimeType }) })
  for (const config of [{ apiKey: '' }, { maxOptions: 1 }, { model: 'override' }])
    await run(input, normal, [], config)
  for (const q of [-1, 0, 0.001, 0.3, 0.5, 0.75, 1, 1.3, undefined, 'bad'])
    for (const minConfidence of [undefined, 0.5, 0.8]) {
      await run(
        { ...input, minConfidence },
        {
          answers: {
            path: { choice: 'missing', probabilities: { stop: q, start: 0.5 } },
            quality: { score: q, probabilities: { 0: q, 1: 1, 2: 0.5 } },
            match: { noul: q },
          },
          usage: {},
        },
      )
    }
  for (const reply of [{}, { answers: { path: {} } }, { answers: { ...answers, match: {} } }])
    await run(input, reply)
  for (const status of [429, 502, 503, 504, 529]) await run(input, normal, [status, status])
  for (const reply of [
    'bad',
    'x'.repeat(301),
    { detail: 'no' },
    { detail: [{ loc: ['q', 0], msg: 'invalid' }, { msg: 'more' }] },
    { error: { message: 'failure' } },
  ])
    await run(input, reply, [400])
  for (const [mimeType, data, count] of [
    ['image/png', '', 1],
    ['image/png', 'YQ==', 9],
    ['image/svg+xml', 'YQ==', 1],
  ])
    await run({ ...input, images: Array(count).fill({ mimeType, data }) })
  await run({ ...input, model: 'd1:free', images: [{ mimeType: 'image/png', data: 'YQ==' }] })
  await run(input, normal, [], { decisionsUrl: 'https://local.invalid/', apiKey: '' })
  await run(input, { error: { message: 'denied' } }, [401])
  await run(input, { detail: 'exhausted' }, [429, 429, 429, 429])
}
console.log(JSON.stringify(rows))
