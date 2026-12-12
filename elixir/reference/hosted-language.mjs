import { createProvider } from '@molecule/api-ai-translation-molecule'
import {
  createClassifier,
  MODERATION_SERVICE_LIMITS,
} from '@molecule/api-content-moderation-molecule'
const translation = process.argv[2] === 'translation'
const base = { servicesUrl: 'https://example.test/services/', apiKey: 'fixture' }
const provider = translation ? createProvider(base) : createClassifier(base)
const tests = translation
  ? [
      ['translate', { text: 'hello 👋', targetLang: 'fr' }],
      [
        'translate',
        {
          text: ['🍎', 'one'],
          targetLang: 'es',
          sourceLang: 'en',
          protect: ['one'],
          context: 'fruit',
          ignore: 1,
        },
      ],
      ['translate', { text: [], targetLang: 'es', protect: [], context: '' }],
    ]
  : [
      ['check', 'sample'],
      ['check', 'news', { categories: ['spam'], threshold: 0, ignore: true }],
      ['checkImage', 3],
      ['checkImage', 4, { mimeType: 'image/png', categories: [], threshold: 1, extra: 1 }],
      ['checkImage', 4194305],
    ]
const success = translation
  ? { translations: [{ text: 'bonjour' }] }
  : { flagged: false, categories: [] }
const rows = []
for (const [[op, input, options], status = 200, raw = JSON.stringify(success), config] of [
  ...tests.map((t) => [t]),
  ...[400, 401, 402, 413, 429, 503].map((n) => [
    tests[0],
    n,
    JSON.stringify({ error: 'denied', errorKey: 'broker.error.rateLimited' }),
  ]),
  [tests[0], 500, 'bad'],
  [tests[0], 500, ''],
  [tests[0], 500, '{"errorKey":"unknown","code":"broker.error.rateLimited"}'],
  [tests[0], 200, '{}', { apiKey: '' }],
  ...(translation
    ? []
    : [
        [tests[0], 200, '{}'],
        [tests[0], 200, '[]'],
        [tests[0], 200, 'bad'],
        ...['bad', 'http://example.test', 'https://user@example.com'].map((servicesUrl) => [
          tests[0],
          200,
          '{}',
          { servicesUrl },
        ]),
      ]),
]) {
  const row = { op, input, options, status, raw, config }
  globalThis.fetch = async (url, o) => {
    row.request = [url, o.method, new Headers(o.headers).get('authorization'), JSON.parse(o.body)]
    return new Response(raw, { status, headers: { 'retry-after': '2.2' } })
  }
  try {
    const p = config
      ? (translation ? createProvider : createClassifier)({ ...base, ...config })
      : provider
    row.value = await p[op](op === 'checkImage' ? Buffer.alloc(input, 255) : input, options)
  } catch (e) {
    row.error = [e.status, e.errorKey, e.message, e.retryAfterSeconds]
  }
  if (translation) {
    const usage = await provider.getUsage()
    row.usage = [usage.characterCount, String(usage.characterLimit)]
  }
  rows.push(row)
}
const extra = translation
  ? await provider.getSupportedLanguages('target')
  : MODERATION_SERVICE_LIMITS
console.log(JSON.stringify({ rows, extra }))
