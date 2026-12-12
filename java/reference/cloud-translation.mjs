const rows = []
const original = globalThis.setTimeout
try {
  for (const vendor of ['google', 'deepl']) {
    const { createProvider } = await import('@molecule/api-ai-translation-' + vendor)
    for (let i = 0; i < 60; i++) {
      const google = vendor === 'google'
      const config = {
        apiKey: i % 2 ? 'demo' : 'demo:fx',
        defaultFormality: i % 2 ? 'less' : undefined,
        defaultModelType: i % 2 ? 'quality_optimized' : undefined,
      }
      const provider = createProvider(config)
      const calls = [],
        delays = []
      const source = [
        '<b>Hi</b> "A&B" {{value}}',
        '{{value}} and ++ $1',
        '日本語 & X',
        'a\nb',
        'x < y && y > a',
      ]
      const texts = Array.from(
        { length: i % 10 === 0 ? 153 : i % 3 === 0 ? 5 : i % 7 },
        (_, k) => source[k % source.length],
      )
      if (i === 2) texts.push('a'.repeat(25001), 'b')
      const input = {
        text: texts,
        targetLang: 'de',
        sourceLang: i % 3 ? 'en' : undefined,
        protect: i % 4 ? ['', '<b>', '{{value}}', '++', 'A&B', '$1', '{{'] : undefined,
        tagHandling: i % 5 === 1 ? 'html' : undefined,
        preserveFormatting: i % 2 === 1,
        formality: i % 4 === 0 ? 'more' : undefined,
        modelType: i % 3 === 0 ? 'latency_optimized' : undefined,
        glossaryId: i % 7 ? 'terms' : undefined,
        context: i % 2 ? 'info' : undefined,
      }
      const row = { vendor, i, config, input, calls, delays }
      globalThis.setTimeout = (fn, ms) => {
        delays.push(ms)
        queueMicrotask(fn)
      }
      globalThis.fetch = async (url, options) => {
        const body = options.body ? JSON.parse(options.body) : undefined
        const count = calls.length
        const status =
          i % 13 === 1
            ? 429
            : i % 13 === 2
              ? 400
              : count === 0 && i % 13 === 3
                ? 503
                : count === 0 && i % 13 === 4
                  ? 403
                  : count === 0 && i % 13 === 5
                    ? 529
                    : 200
        let response
        if (status !== 200)
          response = google ? { error: { message: 'rate limit' } } : { message: 'limit' }
        else if (url.includes('languages'))
          response = google
            ? { data: { languages: [{ language: 'en', name: 'English' }, { language: 'uk' }] } }
            : [
                { language: 'DE', name: 'German', supports_formality: true },
                { language: 'EN', name: 'English' },
              ]
        else if (url.includes('usage')) response = { character_count: 123, character_limit: 995 }
        else {
          const translations = (google ? body.q : body.text).map((text, index) => {
            const value = 'T: ' + text + ' &gt; &amp; &#65; &#x1f381; &nbsp;'
            return google
              ? { translatedText: value, detectedSourceLanguage: index % 2 ? 'en' : undefined }
              : { text: value, detected_source_language: 'EN' }
          })
          response = google ? { data: { translations } } : { translations }
        }
        const headers = i % 2 ? { 'retry-after': '2' } : {}
        calls.push({
          url,
          method: options.method,
          headers: options.headers,
          body,
          status,
          response,
          replyHeaders: headers,
        })
        return Response.json(response, { status, headers })
      }
      try {
        row.value = await provider.translate(input)
        row.languages = await provider.getSupportedLanguages('target')
        const usage = await provider.getUsage()
        row.count = usage.characterCount
        row.limit = Number.isFinite(usage.characterLimit) ? usage.characterLimit : null
      } catch (e) {
        row.error = e.message
        row.status = e.status
      }
      rows.push(row)
    }
  }
} finally {
  globalThis.setTimeout = original
}
process.stdout.write(JSON.stringify(rows))
