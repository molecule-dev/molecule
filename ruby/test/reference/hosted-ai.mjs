const cases = {}
const questions = { a: { type: 'yesNo', instructions: 'ready?' } }
const generate = {
  prompt: 'blue',
  quality: 'high',
  model: 'gpt-image-1',
  size: '1024x1536',
  n: 4,
  ignored: true,
}
const decide = { questions, state: { id: 3 }, minConfidence: 0, images: [], model: 'ignored' }
const synthesize = { input: 'hello' }
const transcribe = {
  audio: [0, 1, 128, 255],
  filename: 'a.mp3',
  prompt: 'hi',
  model: 'x',
  language: 'en',
}
const results = {
  generate: {
    images: [
      { url: 'ignored', base64: 'AQ==', seed: 0, revisedPrompt: 'blue' },
      { base64: 'AQ==' },
    ],
    model: 'ok',
  },
  decide: { answers: { a: { answer: true } } },
  synthesize: { audio: 'AAGA/w==', contentType: 'audio/wav' },
  transcribe: { text: 'hello' },
}
for (const [kind, methods] of Object.entries({
  decisions: {
    decide: [
      decide,
      { ...decide, questions: {} },
      {
        ...decide,
        questions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, questions.a])),
      },
      { ...decide, state: '🌱'.repeat(50001) },
    ],
  },
  'image-generation': {
    generate: [
      generate,
      { prompt: 'ok' },
      ...Object.entries({ prompt: ' ', size: '256', model: 'no', quality: 'auto', n: 1.5 }).map(
        ([k, v]) => ({ ...generate, [k]: v }),
      ),
      { prompt: '🌱'.repeat(1001) },
    ],
  },
  speech: {
    synthesize: [
      synthesize,
      { ...synthesize, speed: 1.5, responseFormat: 'wav', model: 'x', voice: 'test' },
    ],
    transcribe: [transcribe, { audio: [], filename: '' }],
  },
})) {
  const { createProvider } = await import('@molecule/api-ai-' + kind + '-molecule')
  const rows = (cases[kind] = [])
  for (const [method, inputs] of Object.entries(methods)) {
    async function check(input, status = 200, payload = results[method], config = {}) {
      const calls = []
      const settings = { apiKey: 'sample', servicesUrl: 'https://broker.invalid/api///', ...config }
      const client = createProvider(settings)
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
      globalThis.fetch = async (url, options) => {
        calls.push([url, options.method, options.headers, JSON.parse(options.body)])
        return new Response(text, { status })
      }
      let outcome
      try {
        const params =
          method === 'transcribe' ? { ...input, audio: Uint8Array.from(input.audio) } : input
        const result = await client[method](params)
        if (method === 'synthesize') result.audio = Array.from(result.audio)
        outcome = { result }
      } catch (error) {
        outcome = { message: error.message, status: error.status, errorKey: error.errorKey }
      }
      rows.push({ input, settings, text, method, status, calls, outcome })
    }
    for (const input of inputs) await check(input)
    for (const status of [400, 401, 402, 413, 429, 500, 503])
      await check(inputs[0], status, { error: 'fixture', errorKey: 'test.key' })
    await check(inputs[0], 502, 'gateway')
    await check(inputs[0], 200, results[method], { apiKey: '' })
    if (method === 'generate') await check(inputs[0], 200, {})
    if (method === 'synthesize')
      await check(inputs[0], 200, results[method], { defaultVoice: 'test', defaultTTSModel: 'x' })
  }
}
console.log(JSON.stringify(cases))
