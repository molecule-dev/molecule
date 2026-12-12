const questions = {
  grade: { type: 'score', instructions: 'rate', criteria: ['low', 'mid', 'high'] },
  pick: { type: 'choice', instructions: 'pick', criteria: { a: 'blue', b: 'red' } },
  ok: { type: 'yesNo', instructions: 'ok?', criteria: { yes: 'valid', no: 'invalid' } },
}
const input = { state: { value: 0 }, questions, minConfidence: 0.7 }
const answers = {
  grade: { probabilities: { 0: -1, 1: 0.4, 2: 0.6 } },
  pick: { choice: 'missing', probabilities: { a: 0.3, b: 1.5 } },
  ok: { noul: 0.5 },
}
const success = { answers, usage: { input_tokens: 3, output_tokens: 1 }, model: 'test' }
const images = [{ mimeType: 'image/png', data: 'AA==' }]
const results = {}
for (const name of ['kev', 'jeff', 'jev', 'laya', 'intern-decision', 'liquid-d1']) {
  const { createProvider } = await import('@molecule/api-ai-decisions-' + name)
  const provider = createProvider({
    baseUrl: 'http://localhost:8888///',
    apiKey: 'fixture',
    headers: () => ({ 'x-project': 'local' }),
  })
  const rows = (results[name] = [])
  const cases = [
    [input],
    [{ ...input, images }],
    [{ ...input, images, model: 'd1:free' }],
    [
      { ...input, model: 'other', state: false },
      {
        ...success,
        answers: {
          grade: { score: 1.2 },
          pick: { choice: 'a', probabilities: { b: 1 } },
          ok: { noul: -1 },
        },
      },
    ],
    [
      { state: 0, questions: { ok: { type: 'yesNo', instructions: 'ok?' } } },
      { answers: { ok: { noul: 1.1 } } },
    ],
    [{ questions }],
    [{ state: 0 }],
    [input, {}],
    [input, { answers: { ...answers, ok: {} } }],
    [{ ...input, images: [{ mimeType: 'invalid', data: 'AA==' }] }],
    [{ ...input, images: Array(9).fill(images[0]) }],
    [{ ...input, images: [{ ...images[0], data: '' }] }],
    [{ ...input, questions: { pick: { ...questions.pick, criteria: {} } } }],
    [{ ...input, questions: { grade: { ...questions.grade, criteria: ['a'] } } }],
    [input, { detail: 'bad' }, 400],
    [input, { error: { message: 'denied' } }, 403],
    [input, { detail: [{ loc: ['questions', 'ok'], msg: 'invalid' }] }, 422],
    [input, success, 200, true],
    [
      {
        ...input,
        questions: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => ['k' + i, questions.ok]),
        ),
      },
    ],
  ]
  for (const [request, body = success, status = 200, retry = false] of cases) {
    const row = { input: request, body, status, retry, calls: [] }
    globalThis.fetch = async (url, options) => {
      const { authorization, 'x-project': project } = options.headers
      row.calls.push({
        url,
        method: options.method,
        authorization,
        project,
        body: JSON.parse(options.body),
      })
      if (retry && row.calls.length === 1)
        return new Response('', { status: 429, headers: { 'retry-after': '0.001' } })
      return Response.json(body, { status })
    }
    try {
      row.result = await provider.decide(request)
    } catch (e) {
      row.error = e.message
      row.code = e.status
    }
    rows.push(row)
  }
}
console.log(JSON.stringify(results))
