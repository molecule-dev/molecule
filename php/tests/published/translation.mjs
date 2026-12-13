const name = process.argv[2]
const { createProvider } = await import('@molecule/api-ai-translation-' + name)
const google = name === 'google'
const requests = []
const replies = []
const config = { apiKey: 'fixture:fx', baseUrl: 'https://example.test' }
let retry = true,
  fail = false
globalThis.fetch = async (url, opts) => {
  const body = opts.body ? JSON.parse(opts.body) : null
  requests.push({ url, method: opts.method, body, headers: opts.headers })
  let status = 200,
    data
  if (fail) {
    status = 400
    data = google ? { error: { message: 'invalid language' } } : { message: 'invalid language' }
  } else if (retry) {
    status = google ? 403 : 529
    data = { message: 'rate limit' }
    retry = false
  } else if (url.includes('languages'))
    data = google
      ? { data: { languages: [{ language: 'de', name: 'German' }, { language: 'fr' }] } }
      : [
          { language: 'DE', name: 'German', supports_formality: false },
          { language: 'FR', name: 'French' },
        ]
  else if (url.includes('usage')) data = { character_count: 42, character_limit: 123 }
  else {
    const texts = (body.q ?? body.text).map(
      (text) =>
        text.replaceAll('hello', 'bonjour').replace(/>(\d+)<\//g, '> $1 </') + ' &amp; &#x41;&#66;',
    )
    data = google
      ? {
          data: {
            translations: texts.map((translatedText, i) =>
              i === 0 ? { translatedText, detectedSourceLanguage: 'en' } : { translatedText },
            ),
          },
        }
      : { translations: texts.map((text) => ({ text, detected_source_language: 'EN' })) }
  }
  replies.push({ status, data })
  return Response.json(data, { status, headers: { 'retry-after': '0' } })
}
const provider = createProvider(config)
const cases = []
async function test(method, ...args) {
  try {
    cases.push({ method, args, result: await provider[method](...args) })
  } catch (e) {
    cases.push({ method, args, error: e.message, status: e.status })
  }
}
await test('getSupportedLanguages', 'target')
for (const options of [
  { text: [] },
  { text: 'hello <world> & friends' },
  {
    text: ['hello Alex & Sam 💡', 'hello Alex.', '0', 'hello <x>'],
    sourceLang: 'EN',
    protect: ['Alex', 'Alex & Sam', 'Alex', '', '0', '<x>'],
    formality: 'more',
    glossaryId: 'test',
    context: 'menu',
    preserveFormatting: false,
    modelType: 'quality_optimized',
  },
  { text: '<p>hello Bob</p>', tagHandling: 'html', protect: ['Bob'] },
  { text: Array.from({ length: 130 }, (_, i) => 'hello ' + i) },
  { text: ['x'.repeat(24999), '🔍'] },
])
  await test('translate', { targetLang: 'FR', ...options })
await test('getUsage')
fail = true
await test('translate', { targetLang: 'bad', text: 'hello' })
console.log(JSON.stringify({ config, cases, requests, replies }))
