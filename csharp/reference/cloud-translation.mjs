import { createProvider as googleProvider } from '@molecule/api-ai-translation-google'
import { createProvider as deeplProvider } from '@molecule/api-ai-translation-deepl'
const cases = []
const timers = globalThis.setTimeout
for (const google of [true, false]) {
  const texts = [
    'hello <a> & @name {{x}}!',
    'go ➕ Go & FOO',
    '<p>FOO and @name</p>',
    'é &lt; &#39; 🚂',
  ]
  const requests = [
    { text: [] },
    { text: 'plain' },
    { text: Array.from({ length: 260 }, (_, i) => 'test' + i) },
    { text: ['f'.repeat(24998), '🚂', 'x', '1'.repeat(25001), 'b'] },
  ]
  for (const tagHandling of [undefined, 'html', 'xml'])
    for (const protect of [
      [],
      ['FOO', '@name', '{{x}}', '&', '@name', ''],
      ['@', '@name', '<a>', 'FOO', 'F'],
    ])
      for (const extra of [
        {},
        {
          sourceLang: 'EN',
          formality: 'more',
          modelType: 'quality_optimized',
          preserveFormatting: false,
          glossaryId: 'gloss',
          context: 'store',
        },
      ])
        requests.push({ text: texts, tagHandling, protect, ...extra })
  const errors = [
    [403, 'rate limit'],
    [403, 'denied'],
    [456, 'quota'],
    [400, 'x'.repeat(202)],
    [500, '{"message":"service","error":{"message":"bad request"}}'],
    [502, '{}'],
    [429, 'retry'],
    [503, 'slow'],
    [504, 'timeout'],
    [529, 'busy'],
  ]
  for (const op of ['translate', 'languages', ...(google ? [] : ['usage'])]) {
    const rows =
      op === 'translate'
        ? requests.map((input) => ({ input: { targetLang: 'FR', ...input } }))
        : [{}, { type: 'source' }, { type: 'target' }]
    for (const [status, reply] of errors)
      for (const recover of [false, true])
        rows.push({ status, reply, recover, input: { text: 'one', targetLang: 'FR' } })
    for (const [i, args] of rows.entries()) {
      const config = {
        apiKey: i % 2 ? 'demo:fx' : 'demo',
        ...(i % 3 === 0
          ? {
              baseUrl: 'https://translate.example.invalid/base',
              defaultFormality: 'less',
              defaultModelType: 'quality_optimized',
            }
          : {}),
      }
      const provider = (google ? googleProvider : deeplProvider)(config)
      const calls = [],
        delays = []
      globalThis.setTimeout = (fn, ms) => {
        delays.push(ms)
        queueMicrotask(fn)
      }
      globalThis.fetch = async (url, init) => {
        const body = init.body ? JSON.parse(init.body) : null
        const call = { url, headers: init.headers, method: init.method, body }
        const status = args.status && (!args.recover || calls.length === 0) ? args.status : 200
        const retry = i % 3 === 0 ? '2' : i % 3 === 1 ? '75' : undefined
        let reply = args.reply
        if (status === 200) {
          const languages = [
            { language: 'en', name: 'English', supports_formality: true },
            { language: 'ja', name: 'Japanese', supports_formality: false },
            { language: 'fr', ...(google ? {} : { name: 'French' }) },
          ]
          if (op === 'languages')
            reply = JSON.stringify(google ? { data: { languages } } : languages)
          else if (op === 'usage')
            reply = JSON.stringify({ character_count: 417, character_limit: 500000 })
          else {
            const translations = (body.q ?? body.text).map((text, j) => {
              const translated = '&quot;&#x41;&#39;' + text.replace('>0<', '> 0 <') + ' &amp; &NOT;'
              return google
                ? { translatedText: translated, ...(j % 2 ? { detectedSourceLanguage: 'de' } : {}) }
                : { text: translated, detected_source_language: 'DE' }
            })
            reply = JSON.stringify(google ? { data: { translations } } : { translations })
          }
        }
        calls.push({ request: call, status, retry, reply })
        return new Response(reply, { status, headers: retry ? { 'retry-after': retry } : {} })
      }
      const row = { google, config, op, input: args.input, type: args.type, calls, delays }
      try {
        row.result =
          op === 'translate'
            ? await provider.translate(args.input)
            : op === 'languages'
              ? await provider.getSupportedLanguages(args.type)
              : await provider.getUsage()
      } catch (e) {
        row.error = e.message
        row.status = e.status
      }
      if (google) row.characters = (await provider.getUsage()).characterCount
      globalThis.setTimeout = timers
      cases.push(row)
    }
  }
}
console.log(JSON.stringify(cases))
