const out = {}
const data = {
  results: [{ categories: { spam: true, hate: false }, category_scores: { spam: 0.2, hate: 0.8 } }],
}
const opts = { categories: ['hate'], threshold: 0.8, ignored: true }
for (const name of ['openai', 'molecule']) {
  const { createClassifier } = await import('@molecule/api-content-moderation-' + name)
  const config = {
    apiKey: 'fixture',
    baseUrl: 'https://vendor.invalid/v1/',
    servicesUrl: 'https://broker.invalid/api/v1/services/',
  }
  const ok =
    name === 'openai'
      ? data
      : { flagged: true, categories: [{ category: 'spam', flagged: true, score: 0.2 }] }
  const cases = []
  for (const [method, args, data, status = 200] of [
    ['check', ['Hello'], ok],
    ['check', ['Text', opts], ok],
    ['checkImage', ['AQID', { ...opts, mimeType: 'image/png' }], ok],
    ['checkImage', ['AQID'], ok],
    ['check', ['Another', { threshold: 0 }], ok],
    ['check', ['foo'], []],
    ['check', ['foo'], { results: [{ other: true }] }],
    ...(name === 'openai'
      ? [['check', ['foo'], { results: [{ categories: { x: false }, category_scores: { x: 2 } }] }]]
      : [['checkImage', ['oversize']]]),
    ...[400, 401, 402, 413, 429, 500, 503].map((s) => [
      'check',
      ['test'],
      { errorKey: 'broker.error.rateLimited' },
      s,
    ]),
  ]) {
    const c = { method, args, data, status }
    globalThis.fetch = async (url, options) => {
      c.url = String(url)
      c.authorization = options.headers.authorization
      c.body = JSON.parse(options.body)
      return Response.json(data, { status, headers: { 'retry-after': '1.4' } })
    }
    const params = structuredClone(args)
    if (method === 'checkImage')
      params[0] =
        params[0] === 'oversize' ? Buffer.alloc(4194305) : Buffer.from(params[0], 'base64')
    try {
      c.result = await createClassifier(config)[method](...params)
    } catch (e) {
      c.error = e.message
      c.code = e.status
      c.key = e.errorKey
      c.retry = e.retryAfterSeconds
    }
    cases.push(c)
  }
  out[name] = { cases, config }
}
console.log(JSON.stringify(out))
