import { createProvider as openai } from '@molecule/api-ai-embeddings-openai'
import { createProvider as molecule } from '@molecule/api-ai-embeddings-molecule'
const output = {}
const set = globalThis.setTimeout
for (const [name, createProvider] of Object.entries({ openai, molecule })) {
  const rows = []
  const isHosted = name === 'molecule'
  const urlKey = isHosted ? 'servicesUrl' : 'baseUrl'
  const base = { apiKey: 'fixture-only', [urlKey]: 'https://adapter.invalid/v1/', maxBatchSize: 2 }
  const cases = [
    ['empty', {}, []],
    ['query', { dimensions: 2 }, 'query'],
    ['docs', {}, ['a', 'b', 'c']],
    ['batch', {}, Array.from({ length: 257 }, (_, i) => String(i))],
    ['custom', {}, 'text'],
    ['invalid_url', { [urlKey]: 'https://example.test/?x=1' }],
    ['invalid_auth', { [urlKey]: 'https://test@example.test' }],
    [
      'no_key',
      { apiKey: '', [urlKey]: isHosted ? 'https://adapter.invalid' : 'https://api.openai.com' },
    ],
    ...(isHosted
      ? [
          ['insecure', { servicesUrl: 'http://example.test' }],
          ['private', { servicesUrl: 'http://127.0.0.1:4000' }],
          ['oversize', {}, '𝄞'.repeat(16001)],
        ]
      : [
          ['bad_size', { maxBatchSize: 0 }],
          ['local', { apiKey: '', baseUrl: 'http://localhost:9999' }],
          ['duplicate', {}, ['a', 'b']],
          ['invalid_index'],
        ]),
    ...[
      'transport',
      'invalid_json',
      'list',
      'invalid',
      'missing',
      'recover',
      400,
      401,
      402,
      429,
      500,
      503,
      529,
    ].map((x) => [x]),
  ]
  for (const [mode, overrides = {}, input = 'test'] of cases) {
    const config = { ...base, ...overrides }
    const method = mode === 'query' ? 'embedQuery' : mode === 'docs' ? 'embedDocuments' : 'embed'
    const params =
      method === 'embed'
        ? { input, ...(mode === 'custom' ? { model: 'custom', dimensions: 3 } : {}) }
        : input
    const row = { config, params, method, requests: [], delays: [] }
    globalThis.setTimeout = (fn, ms, ...args) => {
      row.delays.push(ms)
      return set(fn, 0, ...args)
    }
    globalThis.fetch = async (url, { method, headers, body, redirect }) => {
      const payload = JSON.parse(body)
      const request = { url, method, headers, body: payload, redirect }
      row.requests.push(request)
      if (mode === 'transport') throw Error('offline')
      const status =
        mode === 'recover' && row.requests.length === 1
          ? 503
          : typeof mode === 'number'
            ? mode
            : 200
      const vectors = payload.input.map((_, i) => [i, 0.5])
      if (mode === 'invalid') vectors[0] = ['bad']
      if (mode === 'missing') vectors.pop()
      const data = vectors
        .map((embedding, index) => ({
          embedding,
          index: mode === 'invalid_index' ? -1 : mode === 'duplicate' ? 0 : index,
        }))
        .reverse()
      const result =
        status !== 200
          ? { errorKey: 'unknown', code: 'broker.error.rateLimited', message: 'hidden' }
          : mode === 'list'
            ? []
            : isHosted
              ? {
                  model: 'returned',
                  embeddings: vectors,
                  usage: { promptTokens: 2, totalTokens: 3 },
                }
              : { model: 'returned', data, usage: { prompt_tokens: 2, total_tokens: 3 } }
      const raw = mode === 'invalid_json' ? '{' : JSON.stringify(result)
      request.response = { status, raw }
      return new Response(raw, { status, headers: { 'retry-after': '1.1' } })
    }
    try {
      const p = createProvider(config)
      row.name = p.name
      row.result = await p[method](params)
    } catch (e) {
      row.error = [e.message, e.status, e.errorKey, e.retryAfterSeconds]
    }
    rows.push(row)
  }
  output[name] = rows
}
process.stdout.write(JSON.stringify(output))
