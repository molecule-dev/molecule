import { createProvider } from '@molecule/api-web-search-brave'
const rows = []
for (const opts of [
  { apiKey: '' },
  { apiKey: 'fixture' },
  {
    apiKey: 'fixture',
    baseUrl: 'https://search.example///',
    count: 11,
    country: 'de',
    searchLang: 'en',
  },
]) {
  const provider = createProvider(opts)
  for (const [query, options] of [
    ['  ', {}],
    ['x'.repeat(401), {}],
    ['x'.repeat(400), {}],
    ['search a+b & café', {}],
    ['q', { count: 0, country: 'us', searchLang: 'es' }],
    ['q', { count: 55, country: '', searchLang: '' }],
  ]) {
    for (const [status, body] of [
      [200, '{}'],
      [
        200,
        '{"query":{"original":"test"},"web":{"results":[{"title":"t","url":"https://example.test","description":"hi"},{"description":""},{}]}}',
      ],
      [202, 'bad'],
      [429, 'x'.repeat(256)],
      [503, 'retry'],
    ]) {
      const row = { opts, query, options, status, body, calls: [], outcome: {} }
      globalThis.fetch = async (url, init) => {
        row.calls.push({ url, headers: init.headers })
        return new Response(body, { status })
      }
      try {
        row.outcome.result = await provider.search(query, options)
      } catch (e) {
        row.outcome.error = e.message
        row.outcome.status = e.status
      }
      rows.push(row)
    }
  }
}
console.log(JSON.stringify(rows))
