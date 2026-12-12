import { createProvider } from '@molecule/api-web-search-brave'
const rows = []
for (const [query, options, status = 200, raw = '{}', key = 'fixture'] of [
  [''],
  ['   '],
  [null],
  ['x'.repeat(401)],
  ['x', null, 200, '{}', ''],
  ['a ~*% +&?', null],
  ['hello', { country: '', count: 0, searchLang: '' }],
  [
    'hello',
    { country: 'fr', count: 101, searchLang: 'fr' },
    200,
    JSON.stringify({
      query: { original: 'HELLO' },
      web: {
        results: [
          { title: 't', description: 'desc', url: 'https://example.test', ignored: 1 },
          { description: '' },
          {},
        ],
      },
    }),
  ],
  ['x', null, 429, 'a'.repeat(203)],
  ['x', null, 500, 'offline'],
  ['x', null, 200, 'bad'],
]) {
  const row = { query, options, status, raw, key }
  globalThis.fetch = async (url, o) => {
    row.request = [url, o.headers.Accept, o.headers['X-Subscription-Token']]
    return new Response(raw, { status })
  }
  try {
    row.value = await createProvider({
      apiKey: key,
      count: 9,
      country: 'us',
      searchLang: 'en',
    }).search(query, options)
  } catch (e) {
    row.error = [e.status, e.message]
  }
  rows.push(row)
}
console.log(JSON.stringify(rows))
