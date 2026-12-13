const cases = {}
const yes = { type: 'yesNo', instructions: 'ready?', criteria: { yes: 'ready', no: 'wait' } }
const rank = { type: 'score', instructions: 'rate', criteria: ['low', 'middle', 'high'] }
const pick = { type: 'choice', instructions: 'choose', criteria: { a: 'first', b: 'second' } }
const input = { state: { count: 2 }, questions: { yes, rank, pick }, minConfidence: 0.6 }
const image = { mimeType: 'image/png', data: 'AA==' }
const response = {
  answers: {
    yes: { noul: 0.5 },
    rank: { probabilities: { 0: -1, 1: 0.25, 2: 0.75 } },
    pick: { choice: 'missing', probabilities: { a: 0.2, b: 5, c: 1 } },
  },
  model: 'loaded',
  usage: { input_tokens: 15 },
}
for (const name of ['jeff', 'jev', 'kev', 'laya', 'intern-decision', 'liquid-d1']) {
  const { createProvider } = await import('@molecule/api-ai-decisions-' + name)
  const rows = (cases[name] = [])
  async function compare(data = input, result = response, options = {}, statuses = []) {
    const calls = []
    const config = { baseUrl: 'https://example.invalid///', apiKey: 'synthetic', ...options }
    const client = createProvider({ ...config, headers: () => ({ 'x-request': 'fixture' }) })
    const remaining = [...statuses]
    globalThis.fetch = async (url, options) => {
      calls.push([url, options.method, options.headers, JSON.parse(options.body)])
      const status = remaining.shift() ?? 200
      return new Response(typeof result === 'string' ? result : JSON.stringify(result), {
        status,
        headers: { 'retry-after': '0.001' },
      })
    }
    let outcome
    try {
      outcome = { result: await client.decide(data) }
    } catch (error) {
      outcome = { error: error.message, status: error.status }
    }
    rows.push({ data, result, config, statuses, calls, outcome })
  }
  if (name === 'liquid-d1') {
    await compare({ ...input, images: [image], model: 'd1:free' })
    await compare({ ...input, images: [image] }, response, {
      decisionsUrl: 'http://localhost:9000/',
      apiKey: '',
    })
    await compare(
      { state: {}, questions: { ['__proto__']: yes } },
      { answers: { ['__proto__']: { noul: 0.1 } } },
    )
  }
  await compare()
  await compare(
    { ...input, model: 'other', minConfidence: 0.5 },
    {
      answers: {
        yes: { noul: 1.2 },
        pick: { choice: 'b', probabilities: { a: 0.9, b: 0.1 } },
        rank: { score: 1.25, probabilities: { 1: 0.5, 2: 0.5 } },
      },
    },
  )
  await compare(
    { ...input, state: false, questions: { yes: { type: 'yesNo', instructions: 'test' } } },
    { answers: { yes: { noul: -0.1 } } },
    { model: 'configured' },
  )
  for (const data of [
    { state: null },
    { questions: {} },
    { images: [image] },
    { images: [{ ...image, mimeType: 'image/gif' }] },
    { images: [{ ...image, data: '' }] },
    { images: [{ ...image, mimeType: 'application/pdf' }] },
    { images: Array(9).fill(image) },
    { questions: { yes: { type: 'invalid' } } },
    { questions: { pick: { ...pick, criteria: {} } } },
    { questions: { rank: { ...rank, criteria: ['x'] } } },
    { questions: { rank: { ...rank, criteria: Array(256).fill('label') } } },
    { questions: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, yes])) },
  ])
    await compare({ ...input, ...data })
  await compare(input, response, { maxOptions: 1 })
  await compare(input, response, { apiKey: '' })
  await compare(input, { answers: { yes: { noul: 'wrong' } } })
  await compare(input, { answers: {} })
  await compare(input, response, {}, [429, 502, 529])
  await compare(input, { detail: 'overload' }, {}, [503, 504, 503, 503])
  await compare(
    input,
    { detail: [{ loc: ['body', 'q'], msg: 'missing' }, { msg: 'invalid' }] },
    {},
    [422],
  )
  await compare(input, { error: { message: 'unavailable' } }, {}, [403])
  await compare(input, 'x'.repeat(301), {}, [500])
  await compare(input, 'failure', {}, [400])
}
console.log(JSON.stringify(cases))
