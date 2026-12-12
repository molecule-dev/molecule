delete process.env.LIQUID_DECISIONS_URL
const groups = []
const choice = { type: 'choice', instructions: 'choose', criteria: { a: 'first', b: 'other' } }
const score = { type: 'score', instructions: 'score', criteria: ['low', 'mid', 'high'] }
const binary = { type: 'yesNo', instructions: 'yes?', criteria: { yes: 'ok', no: 'no' } }
const state = { text: 'item' }
const input = { state, questions: { c: choice, s: score, b: binary } }
const image = { mimeType: 'image/png', data: 'AA==' }
const answers = {
  c: { probabilities: { a: -1, b: 1.2 } },
  s: { probabilities: { 0: 0.1, 1: 0.3, 2: 0.6 } },
  b: { noul: 0.5 },
}
const ok = { model: 'result', usage: { input_tokens: 4, output_tokens: 3 }, answers }
for (const name of ['liquid-d1', 'laya', 'kev', 'jeff', 'jev', 'intern-decision']) {
  const { createProvider } = await import('@molecule/api-ai-decisions-' + name)
  const rows = []
  const provider = createProvider({
    baseUrl: 'https://decision.example///',
    apiKey: 'contract',
    headers: async () => ({ 'x-test': 'yes' }),
  })
  async function run(input, response = ok, codes = [200]) {
    const requests = []
    globalThis.fetch = async (url, options) => {
      const status = codes[requests.length]
      requests.push({
        url,
        method: options.method,
        headers: options.headers,
        body: JSON.parse(options.body),
      })
      return new Response(JSON.stringify(response), { status, headers: { 'retry-after': '0.001' } })
    }
    let outcome
    try {
      outcome = { result: await provider.decide(input) }
    } catch (e) {
      outcome = { error: e.message, status: e.status }
    }
    rows.push({ input, response, codes, requests, outcome })
  }
  await run(input)
  await run({ ...input, model: 'other', minConfidence: 0.8 }, ok, [429, 502, 529, 200])
  for (const noul of [-5, 0.25, 0.49, 1.1, 'yes'])
    await run(
      { ...input, minConfidence: 0.6 },
      {
        answers: {
          c: { choice: 'a', probabilities: { b: 0.8 } },
          s: { score: 0, probabilities: { 0: 0.4, 1: 0.4 } },
          b: { noul },
        },
      },
    )
  for (const error of [
    { detail: 'bad' },
    { error: { message: 'failure' } },
    { detail: [{ loc: ['q', 0], msg: 'missing' }, { msg: 'another' }] },
  ])
    await run(input, error, [400])
  await run(input, { detail: 'busy' }, [504, 503, 502, 429])
  await run(input, { answers: {} })
  for (const request of [
    {},
    { state },
    { state, questions: {} },
    { state, questions: { q: { type: 'other' } } },
    { state, questions: { q: { ...choice, criteria: {} } } },
    { state, questions: { q: { ...score, criteria: ['only'] } } },
    {
      state,
      questions: Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['q' + i, binary])),
    },
  ])
    await run(request)
  for (const images of [
    [image],
    [{ ...image, mimeType: 'image/gif' }],
    [{ ...image, mimeType: 'text/plain' }],
    [{ ...image, data: '' }],
    Array(9).fill(image),
  ])
    await run({ ...input, images })
  groups.push({ name, rows })
}
process.stdout.write(JSON.stringify(groups))
