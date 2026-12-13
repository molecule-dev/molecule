import { createProvider } from '@molecule/api-ai-translation-molecule'
const rows = []
for (const servicesUrl of [
  'https://service.test/path///',
  'http://127.0.0.1:8080',
  'http://host.docker.internal',
  'http://10.16.0.1',
  'http://172.31.0.1',
  'http://192.168.10.1',
  'http://172.32.0.1',
  'http://public.test',
  'ftp://bad',
  'invalid',
]) {
  for (const [status, reply, apiKey = 'fixture'] of [
    [200, '{"translations":[{"text":"ok"}]}'],
    [400, '{"error":"bad","errorKey":"bad.input"}'],
    [503, 'a'.repeat(210)],
    [401, ''],
    [200, '{}', ''],
  ]) {
    const record = { servicesUrl, apiKey, status, reply, requests: [], results: [] }
    globalThis.fetch = async (url, init) => {
      record.requests.push({
        url,
        method: init.method,
        headers: init.headers,
        body: JSON.parse(init.body),
      })
      return new Response(reply, { status })
    }
    try {
      const provider = createProvider({ servicesUrl, apiKey })
      for (const input of [
        { text: 'Hello 🌎', targetLang: 'fr', protect: [] },
        {
          text: ['Hi {n}', 'Welcome'],
          targetLang: 'zh',
          sourceLang: 'en',
          protect: ['{n}'],
          context: 'button',
          unused: true,
        },
      ]) {
        const result = { input }
        try {
          result.value = await provider.translate(input)
        } catch (e) {
          result.error = e.message
          result.status = e.status
          result.errorKey = e.errorKey
        }
        result.usage = (await provider.getUsage()).characterCount
        record.results.push(result)
      }
    } catch (e) {
      record.error = e.message
    }
    rows.push(record)
  }
}
console.log(
  JSON.stringify({
    rows,
    languages: await createProvider({
      apiKey: '',
      servicesUrl: 'https://test.example',
    }).getSupportedLanguages(),
  }),
)
