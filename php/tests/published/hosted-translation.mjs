import { createProvider } from '@molecule/api-ai-translation-molecule'
const config = { apiKey: 'sample' }
const p = createProvider(config)
const data = { translations: [{ text: 'Bonjour' }] }
const cases = []
for (const [params, status, reply] of [
  [
    {
      text: 'Hello',
      targetLang: 'fr',
      sourceLang: 'en',
      context: 'Greeting',
      protect: ['X'],
      ignore: 1,
    },
    200,
    data,
  ],
  [{ text: ['one', '😀'], targetLang: 'fr', protect: [] }, 200, data],
  [{ text: 'error', targetLang: 'fr' }, 429, { error: 'Wait', errorKey: 'rate' }],
  [{ text: 'error', targetLang: 'fr' }, 503, 'Down'],
]) {
  const c = { params, status, reply }
  globalThis.fetch = async (url, opts) => {
    c.url = String(url)
    c.auth = opts.headers.Authorization
    c.body = JSON.parse(opts.body)
    return typeof reply === 'string'
      ? new Response(reply, { status })
      : Response.json(reply, { status })
  }
  try {
    c.result = await p.translate(params)
  } catch (e) {
    c.error = e.message
    c.key = e.errorKey
  }
  c.count = (await p.getUsage()).characterCount
  cases.push(c)
}
console.log(
  JSON.stringify({
    cases,
    config,
    languages: await p.getSupportedLanguages(),
    unlimited: (await p.getUsage()).characterLimit === Infinity,
  }),
)
