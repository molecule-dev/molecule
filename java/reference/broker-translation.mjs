import { createProvider } from '@molecule/api-ai-translation-molecule'
const rows = []
const api = createProvider({
  apiKey: 'fixture',
  servicesUrl: 'http://127.0.0.1:1024/api/v1/services/',
})
for (let i = 0; i < 96; i++) {
  const input = {
    text: i % 2 ? 'Hello 🌍' : ['🚀', 'ß', 'あ'],
    targetLang: 'es',
    sourceLang: i % 5 ? 'en' : '',
    context: i % 4 ? 'some text' : undefined,
    protect: i % 3 ? ['text'] : [],
    tagHandling: 'html',
    formality: 'less',
  }
  const row = { input, status: [200, 200, 403, 429, 500, 200, 200][i % 7] }
  globalThis.fetch = async (url, options) => {
    row.request = [
      url,
      options.method,
      options.headers.Authorization,
      options.headers['Content-Type'],
      JSON.parse(options.body),
    ]
    row.response =
      row.status === 200
        ? JSON.stringify({
            translations: [input.text]
              .flat()
              .map((text) => ({ text: 'T: ' + text, detectedSourceLang: 'en' })),
          })
        : row.status === 403
          ? ''
          : row.status === 429
            ? JSON.stringify({ error: 'rate limited', errorKey: 'api.rateLimit' })
            : 'bad gateway '.repeat(27)
    return new Response(row.response, { status: row.status })
  }
  try {
    row.value = await (i === 0 ? createProvider({ apiKey: '' }) : api).translate(input)
  } catch (e) {
    row.error = e.message
    row.errorKey = e.errorKey
    row.code = e.status
  }
  row.count = (await api.getUsage()).characterCount
  rows.push(row)
}
process.stdout.write(JSON.stringify({ languages: await api.getSupportedLanguages('target'), rows }))
