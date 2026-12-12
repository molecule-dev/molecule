import { createProvider } from '@molecule/api-web-search-brave'
import { createServer } from 'node:http'
import { once } from 'node:events'
const cases = []
let item
const server = createServer((req, res) => {
  item.request = {
    url: req.url,
    accept: req.headers.accept,
    token: req.headers['x-subscription-token'],
    method: req.method,
  }
  res.writeHead(item.status, { 'content-type': 'application/json' })
  res.end(item.body)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  for (let i = 0; i < 128; i++) {
    const query = ['', ' \t', '🍒'.repeat(201), 'z'.repeat(400), 'crème 🎓 + ~*!&', ' ', 'hello?'][
      i % 7
    ]
    const defaults = i % 2 ? { count: 17, country: 'us', searchLang: 'en' } : {}
    const options =
      i % 3
        ? {
            count: [-2, 1, 16, 30, 0][i % 5],
            country: i % 4 ? '' : 'DE',
            searchLang: i % 5 ? 'fr' : undefined,
          }
        : undefined
    const key = i % 17 ? 'fixture' : ''
    const service = createProvider({
      apiKey: key,
      baseUrl: `http://127.0.0.1:${server.address().port}///`,
      ...defaults,
    })
    const body =
      i % 13 === 0
        ? 'x'.repeat(350)
        : JSON.stringify({
            query: i % 3 === 0 ? { original: 'modified' } : undefined,
            web:
              i % 11 === 0
                ? undefined
                : {
                    results: [
                      { title: 't', description: 'Résumé', url: 'https://example.test' },
                      {},
                      { url: 'x', description: '' },
                    ],
                  },
          })
    item = {
      key,
      query,
      defaults,
      options,
      status: [200, 200, 401, 429, 503, 200][i % 6],
      body,
      name: service.name,
    }
    try {
      item.result = await service.search(query, options)
    } catch (e) {
      item.error = { message: e.message, status: e.status }
    }
    cases.push(item)
  }
  console.log(JSON.stringify(cases))
} finally {
  server.close()
}
