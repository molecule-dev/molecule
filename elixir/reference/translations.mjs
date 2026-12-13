const result = {}
for (const kind of ['google', 'deepl']) {
  const google = kind === 'google'
  const { createProvider } = await import('@molecule/api-ai-translation-' + kind)
  const provider = createProvider({ apiKey: 'fixture:fx' })
  const rows = (result[kind] = [])
  const cases = [
    { text: [] },
    { text: '🌳 <5> & "δ"' },
    {
      text: ['a.b aXb café & Café', '<<Name>> & Hello', 'λ'],
      protect: ['a.b', 'a.b', 'café', '<<Name>>', '&', 'Hello', 'Hell', ''],
      sourceLang: 'EN',
      formality: 'more',
      modelType: 'quality_optimized',
      preserveFormatting: false,
      glossaryId: 'gloss',
      context: 'help',
    },
    { text: '<b>hi &amp; $name</b>', tagHandling: 'html', protect: ['$name'] },
    { text: Array.from({ length: 132 }, (_, i) => 'item ' + i) },
    { text: ['a'.repeat(24999), '🚲', 'b'] },
    { text: 'retry', statuses: [429, 502, 200] },
    { text: 'throttled', statuses: [403, 200] },
    { text: 'quota', statuses: [529, 200] },
    { text: 'broken', statuses: [500, 500, 500, 500, 500, 500] },
    { text: 'blocked', statuses: [401] },
    { op: 'getSupportedLanguages', type: 'target' },
    { op: 'getSupportedLanguages', statuses: [400] },
    { op: 'getUsage' },
  ]
  for (const { op = 'translate', statuses = [], type, ...p } of cases) {
    const calls = [],
      delays = []
    const params = { targetLang: 'FR', ...p }
    globalThis.setTimeout = (f, delay) => {
      delays.push(delay)
      f()
    }
    globalThis.fetch = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null
      const status = statuses[calls.length] ?? 200
      const headers = new Headers(init.headers)
      calls.push({
        url: String(url),
        method: init.method,
        auth: headers.get(google ? 'x-goog-api-key' : 'authorization'),
        body,
        status,
      })
      if (status !== 200)
        return new Response(
          status === 400
            ? 'bad type'
            : JSON.stringify(
                google ? { error: { message: 'rateLimitExceeded' } } : { message: 'quota' },
              ),
          { status, headers: { 'retry-after': '90' } },
        )
      if (op === 'getUsage') return Response.json({ character_count: 235, character_limit: 500 })
      if (op === 'getSupportedLanguages')
        return Response.json(
          google
            ? { data: { languages: [{ language: 'en', name: 'English' }, { language: 'fr' }] } }
            : [
                { language: 'EN', name: 'English', supports_formality: false },
                { language: 'FR', name: 'French' },
              ],
        )
      const rows = (body.q ?? body.text).map((text, i) =>
        google
          ? { translatedText: '&#x41;&#39;' + text, detectedSourceLanguage: i ? 'EN' : undefined }
          : { text: '&#x41;&#39;' + text, detected_source_language: 'EN' },
      )
      return Response.json(google ? { data: { translations: rows } } : { translations: rows })
    }
    let response
    try {
      response = await provider[op](op === 'translate' ? params : type)
    } catch (e) {
      response = { status: e.status, message: e.message }
    }
    rows.push({ op, params, type, calls, delays, response })
  }
}
console.log(JSON.stringify(result))
