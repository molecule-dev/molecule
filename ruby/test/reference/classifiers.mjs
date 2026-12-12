const cases = {}
const entry = {
  flagged: true,
  categories: { alpha: true, beta: false, gamma: false },
  category_scores: { alpha: 0.2, beta: 0.75, gamma: 0.75 },
}
for (const name of ['openai', 'molecule']) {
  const { createClassifier } = await import('@molecule/api-content-moderation-' + name)
  const rows = (cases[name] = [])
  const success = name === 'openai' ? { results: [entry] } : { flagged: false, categories: [] }
  async function check(
    options = {},
    status = 200,
    payload = success,
    overrides = {},
    image = false,
  ) {
    const settings = {
      apiKey: 'sample',
      baseUrl: 'https://example.invalid/v1///',
      servicesUrl: 'https://broker.invalid/api///',
      ...overrides,
    }
    const classifier = createClassifier(settings)
    const calls = []
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    globalThis.fetch = async (url, request) => {
      calls.push([url, request.method, request.headers, JSON.parse(request.body), request.redirect])
      return new Response(text, { status, headers: { 'retry-after': '0.3' } })
    }
    let outcome
    try {
      outcome = {
        result: image
          ? await classifier.checkImage(Uint8Array.from([0, 8, 255]), options)
          : await classifier.check('sample', options),
      }
    } catch (e) {
      outcome = {
        message: e.message,
        status: e.status,
        errorKey: e.errorKey,
        retryAfterSeconds: e.retryAfterSeconds,
      }
    }
    rows.push({ settings, options, image, status, text, calls, outcome })
  }
  for (const opts of [
    {},
    { threshold: 0 },
    { categories: ['beta', 'gamma'] },
    { categories: [], threshold: 0.75 },
    { categories: ['missing'] },
    { threshold: 0.8, mimeType: 'image/png' },
  ]) {
    await check(opts)
    await check(opts, 200, success, { model: 'custom', baseUrl: 'https://example.invalid' }, true)
  }
  await check({}, 200, success, { apiKey: '' })
  for (const status of [301, 401, 402, 413, 429, 500, 503])
    await check({}, status, { errorKey: 'broker.error.rateLimited', error: 'private text' })
  for (const value of [
    'invalid json',
    [],
    {},
    { results: [{}] },
    { results: [{ ...entry, category_scores: { invalid: 2 } }] },
  ])
    await check({}, 200, value)
}
console.log(JSON.stringify(cases))
