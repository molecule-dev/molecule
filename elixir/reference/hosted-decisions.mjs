import { createProvider } from '@molecule/api-ai-decisions-molecule'
const input = {
  state: { value: '📝' },
  questions: { ok: { type: 'yesNo', instructions: 'ready?' } },
  model: 'ignored',
  minConfidence: 0.6,
  images: [{ mimeType: 'image/png', data: 'AA==' }],
}
const cases = [
  {},
  { state: '📝'.repeat(50001), questions: input.questions },
  {
    ...input,
    questions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, input.questions.ok])),
  },
]
const results = []
for (const [request, status, key] of [
  ...cases.map((q) => [q, 200, 'fixture']),
  [input, 200, ''],
  ...[200, 400, 401, 402, 413, 429, 503, 502].map((s) => [input, s, 'fixture']),
]) {
  const row = { request, status, key }
  const provider = createProvider({ servicesUrl: 'http://localhost:8111/services//', apiKey: key })
  globalThis.fetch = async (url, options) => {
    row.call = { url, authorization: options.headers.authorization, body: JSON.parse(options.body) }
    row.text =
      status === 502
        ? 'bad gateway'
        : JSON.stringify(
            status === 200
              ? { answers: { ok: { answer: true, confidence: 1 } } }
              : { error: 'bad request', errorKey: 'bad' },
          )
    return new Response(row.text, { status })
  }
  try {
    row.result = await provider.decide(request)
  } catch (e) {
    row.error = { message: e.message, status: e.status, key: e.errorKey ?? null }
  }
  results.push(row)
}
console.log(JSON.stringify(results))
