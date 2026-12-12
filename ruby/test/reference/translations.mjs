import * as google from '@molecule/api-ai-translation-google'
import * as deepl from '@molecule/api-ai-translation-deepl'
const traces = {}
const config = { apiKey: 'fixture', baseUrl: 'https://example.test/base' }
for (const [name, vendor] of Object.entries({ google, deepl })) {
  const provider = vendor.createProvider(config)
  const events = []
  const isGoogle = name === 'google'
  async function run(method, arg, errors = []) {
    const calls = []
    const trace = { method, arg, calls, waits: [] }
    const saved = globalThis.setTimeout
    globalThis.setTimeout = (fn, ms) => {
      trace.waits.push(ms / 1000)
      queueMicrotask(fn)
    }
    globalThis.fetch = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null
      const data = response(url, body)
      const [status, payload] = errors.shift() ?? [200, data]
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
      calls.push({
        url,
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
        body,
        status,
        text,
      })
      return new Response(text, { status, headers: { 'retry-after': '0' } })
    }
    try {
      trace.result = await provider[method](arg)
    } catch (error) {
      trace.error = { message: error.message, status: error.status }
    } finally {
      globalThis.setTimeout = saved
    }
    events.push(trace)
  }
  function response(url, body) {
    if (url.includes('/usage')) return { character_count: 153, character_limit: 2000 }
    if (url.includes('/languages')) {
      const languages = [
        { language: 'du', name: 'Test', supports_formality: true },
        { language: 'en', supports_formality: false },
      ]
      return isGoogle ? { data: { languages } } : languages
    }
    const translated = (body.q ?? body.text).map(
      (t) => t.replace(/>0</g, '> 0 <') + ' &amp; &#65; &#x1F31F; &quot;',
    )
    return isGoogle
      ? {
          data: {
            translations: translated.map((translatedText, i) => ({
              translatedText,
              detectedSourceLanguage: i ? 'en' : undefined,
            })),
          },
        }
      : { translations: translated.map((text) => ({ text, detected_source_language: 'EN' })) }
  }
  const targetLang = 'DE'
  for (const type of [undefined, 'source', 'target']) await run('getSupportedLanguages', type)
  await run('getUsage')
  for (const text of [
    [],
    ['simple', 'item <&>'],
    Array.from({ length: 130 }, (_, i) => 'word' + i),
    ['🙂'.repeat(12499), 'aa', 'b'],
  ])
    await run('translate', { text, targetLang })
  for (const tagHandling of [undefined, 'xml', 'html']) {
    await run('translate', {
      text: ['A&B is <A> & A and A&B', '&lt; + <i>hi</i>'],
      targetLang,
      protect: ['A', 'A&B', '<A>', '&lt;', '', 'A'],
      sourceLang: 'EN',
      tagHandling,
      formality: 'more',
      modelType: 'quality_optimized',
      preserveFormatting: false,
      context: 'test',
      glossaryId: 'example',
    })
  }
  for (const status of [403, 429, 500, 502, 503, 504, 529])
    await run('translate', { text: 'retry', targetLang }, [[status, 'rateLimitExceeded']])
  for (const error of [
    [403, { error: { message: 'denied' }, message: 'denied' }],
    [456, 'quota'],
    [429, {}],
    [500, 'x'.repeat(200)],
  ])
    await run('translate', { text: 'test', targetLang }, Array(6).fill(error))
  await run('getSupportedLanguages', 'target', [[401, 'unknown']])
  await run('getUsage')
  traces[name] = events
}
console.log(
  JSON.stringify({ config, traces }, (_, value) => (value === Infinity ? 'Infinity' : value)),
)
