import * as embeddings from '@molecule/api-ai-embeddings-molecule'
import * as summary from '@molecule/api-ai-summarization-molecule'
const label = process.argv[2]
const embed = label === 'embeddings'
const mod = embed ? embeddings : summary
const rows = []
const op = embed ? 'embed' : 'summarize'
const valid = embed ? { input: 'a' } : { text: 'a' }
const successes = embed
  ? [
      ['embed', { input: [] }],
      ['embedQuery', 'hello'],
      ['embedDocuments', ['one', 'two']],
      [
        'embed',
        {
          input: Array.from({ length: 513 }, (_, i) => String(i)),
          model: 'm',
          dimensions: 7,
          extra: 1,
        },
      ],
      ['embed', { input: Array(13).fill('a'.repeat(31000)) }],
      ['embed', { input: '😄'.repeat(16000) + 'a' }],
      ...[
        {},
        [],
        { embeddings: [] },
        { embeddings: [[]] },
        { embeddings: [['a']] },
        { embeddings: [[1]], usage: { totalTokens: -1, promptTokens: 1.5 } },
      ].map((data) => ['embed', valid, 200, data]),
    ]
  : [
      ...[
        {},
        { text: '' },
        { text: '😄'.repeat(50001) },
        { text: 'x', format: 'invalid' },
        { text: 'x', focus: 3 },
        { text: 'x', focus: 'y'.repeat(2001) },
        ...['maxWords', 'maxLength', 'sentences', 'attempts'].flatMap((field) =>
          [1.2, 0, 1001].map((n) => ({ text: 'x', [field]: n })),
        ),
      ].map((input) => ['summarize', input]),
      ...['paragraph', 'bullets', 'tldr'].map((format) => [
        'summarize',
        {
          text: 'x',
          format,
          focus: 'abc',
          maxLength: 1000,
          maxWords: 500,
          sentences: 10,
          attempts: 5,
          extra: 'discard',
        },
      ]),
      ['summarize', valid, 200, []],
      ['summarize', valid, 200, { summary: null }],
    ]
for (const [method, input, status = 200, body, options = {}] of [
  ...successes,
  [op, valid, 200, undefined, { apiKey: '' }],
  ...[
    'bad',
    'https://user@example.com',
    'http://example.test',
    'https://example.test/path?q=1',
  ].map((servicesUrl) => [op, valid, 200, undefined, { servicesUrl }]),
  ...[401, 402, 403, 413, 429, 503, 302].map((n) => [
    op,
    valid,
    n,
    { errorKey: 'unknown', code: 'broker.error.rateLimited' },
  ]),
  [op, valid, 400, { errorKey: 'ignore', error: 'private text' }],
  [op, valid, 500, { errorKey: 'broker.error.capacityPaused' }],
  [op, valid, 200, 'broken'],
]) {
  const row = { method, input, options, requests: [] }
  globalThis.fetch = async (url, opts) => {
    const data = JSON.parse(opts.body)
    const response =
      body ??
      (embed
        ? {
            embeddings: data.input.map((_, i) => [i, row.requests.length]),
            usage: { promptTokens: 2, totalTokens: 3 },
            model: 'actual',
          }
        : { summary: 'summary', words: 1 })
    const raw = typeof response === 'string' ? response : JSON.stringify(response)
    row.requests.push({
      request: [url, opts.method, opts.headers.authorization, data],
      status,
      raw,
    })
    return new Response(raw, { status, headers: { 'retry-after': '1.2' } })
  }
  try {
    const provider = mod.createProvider({
      apiKey: 'fixture',
      servicesUrl: 'https://example.test/v1/',
      ...options,
    })
    row.value = await provider[method](input)
  } catch (e) {
    row.error = [e.status, e.errorKey, e.message, e.retryAfterSeconds]
  }
  rows.push(row)
}
console.log(
  JSON.stringify({ limits: embed ? mod.SERVICE_LIMITS : mod.SUMMARIZATION_SERVICE_LIMITS, rows }),
)
