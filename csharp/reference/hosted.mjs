const rows = []
const fixtures = {
  'ai-decisions': [
    [
      'decide',
      {
        state: 'example',
        minConfidence: 0,
        questions: { a: { type: 'yesNo', instructions: 'choose' } },
        model: 'omit',
      },
      { answers: { a: { answer: true } } },
    ],
    ['decide', { questions: {} }],
    ['decide', { questions: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, {}])) }],
  ],
  'ai-speech': [
    ['synthesize', { input: 'hello' }, { audio: 'AQID', contentType: 'audio/wav' }],
    ['transcribe', { audio: 'AQID', language: 'en', filename: 'audio.wav' }, { text: 'hello' }],
  ],
  'web-search': [
    [
      'search',
      { query: 'local', count: 3, country: 'nz', searchLang: 'en', extra: true },
      { results: [] },
    ],
    ['search', { query: 'x'.repeat(401) }],
  ],
  geolocation: [
    ['geocode', { address: 'Main St' }, [{ lat: 1, lng: 2 }]],
    ['reverseGeocode', { lat: 10, lng: -90 }, []],
    ['geocode', { address: ' ' }],
    ['geocode', { address: 'x'.repeat(301) }],
    ['reverseGeocode', { lat: 91, lng: 0 }],
    ['reverseGeocode', { lat: 0, lng: -181 }],
  ],
  'ai-image-generation': [
    [
      'generate',
      {
        prompt: 'rain',
        n: 1,
        model: 'gpt-image-1',
        size: '1024x1024',
        quality: 'low',
        extra: true,
      },
      { images: [{ url: 'temp', base64: 'AQID', seed: 0, revisedPrompt: 'shower' }] },
    ],
    ['generate', { prompt: 'sky' }, {}],
    ['generate', { prompt: '' }],
    ['generate', { prompt: 'a'.repeat(2001) }],
    ...['n', 'size', 'quality', 'model'].map((key) => ['generate', { prompt: 'ok', [key]: 'bad' }]),
  ],
}
for (const [service, cases] of Object.entries(fixtures)) {
  const { createProvider } = await import('@molecule/api-' + service + '-molecule')
  async function run([operation, args, reply], status = 200, apiKey = 'contract') {
    const requests = []
    const text =
      status === 200
        ? JSON.stringify(reply ?? {})
        : status === 502
          ? 'bad gateway'
          : JSON.stringify({ error: 'failed', errorKey: 'test.error' })
    globalThis.fetch = async (url, options) => {
      requests.push({
        url,
        method: options.method,
        authorization: options.headers.authorization,
        contentType: options.headers['content-type'],
        body: JSON.parse(options.body),
      })
      return new Response(text, { status })
    }
    let outcome
    try {
      const provider = createProvider({ servicesUrl: 'https://m.example/services///', apiKey })
      const input =
        operation === 'search'
          ? [args.query, args]
          : operation === 'geocode'
            ? [args.address]
            : operation === 'reverseGeocode'
              ? [args.lat, args.lng]
              : operation === 'transcribe'
                ? [{ ...args, audio: Buffer.from(args.audio, 'base64') }]
                : [args]
      const result = await provider[operation](...input)
      if (operation === 'synthesize') result.audio = Buffer.from(result.audio).toString('base64')
      outcome = { result }
    } catch (e) {
      if (!e.status) throw e
      outcome = { error: e.message, errorKey: e.errorKey, status: e.status }
    }
    rows.push({ service, operation, args, text, status, apiKey, requests, outcome })
  }
  for (const test of cases) await run(test)
  for (const code of [401, 402, 403, 413, 429, 502, 503]) await run(cases[0], code)
  await run(cases[0], 200, '')
}
process.stdout.write(JSON.stringify(rows))
