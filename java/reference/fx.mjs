import { createProvider as ecb } from '@molecule/api-fx-rates-ecb'
import { createProvider as open } from '@molecule/api-fx-rates-openexchange'
import { createServer } from 'node:http'
import { once } from 'node:events'
const feed = process.argv[2]
const e = feed === 'ECB'
const requests = []
const responses = []
const day = (date, rate) =>
  `<Cube time="${date}"><Cube currency="USD" rate="${rate}"/><Cube currency="JPY" rate="156.55"/><Cube currency="AUD" rate="1.5"/><Cube currency="NA" rate="oops"/></Cube>`
function reply(path) {
  if (path.startsWith('/fail/')) return [503, 'outage']
  if (e)
    return [
      200,
      '<gesmes:Envelope xmlns:gesmes="urn:gesmes"><Cube>' +
        (path.includes('hist') ? day('2025-11-21', 1.04) + day('2025-11-20', 1.06) : '') +
        day('2025-11-24', 1.1) +
        '</Cube></gesmes:Envelope>',
    ]
  return [
    200,
    JSON.stringify(
      path.includes('currencies')
        ? { EUR: 'Euro', AUD: 'Dollar', JPY: 'Yen', USD: 'Dollar' }
        : {
            timestamp: path.includes('historical') ? 1763683200 : 1763942400,
            base: 'USD',
            rates: { USD: 0.1, EUR: 0.88, AUD: 1.5, JPY: 157.23 },
          },
    ),
  ]
}
const server = createServer((req, res) => {
  const [status, body] = reply(req.url)
  requests.push([req.url, req.headers.accept])
  responses.push({ status, body })
  res.writeHead(status, { 'Content-Type': e ? 'application/xml' : 'application/json' })
  res.end(body)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const build = (options = {}) =>
  (e ? ecb : open)({ appId: 'fixture +/', baseUrl: origin, ...options })
const cases = []
async function check(p, op, from = 'USD', to = 'EUR', amount = 1, date = null) {
  const opts = date ? { asOf: new Date(date) } : undefined
  const row = { op, from, to, amount, date }
  try {
    row.value = await p[op](
      ...{
        getRate: [from, to, opts],
        convert: [amount, from, to, opts],
        getDailyRates: [opts],
        listSupportedCurrencies: [],
      }[op],
    )
  } catch (err) {
    row.error = err.message.replace(origin, 'https://fixture.invalid')
  }
  cases.push(row)
}
try {
  const p = build()
  for (const date of [
    null,
    '2025-11-24T05:23:00Z',
    '2025-11-23T00:00:00Z',
    '2025-11-21T11:00:00Z',
    '2025-11-20T00:00:00Z',
  ]) {
    await check(p, 'getDailyRates', 'USD', 'EUR', 1, date)
    for (const from of ['EUR', 'USD', 'JPY', 'AUD', 'XXX'])
      for (const to of ['EUR', 'USD', 'JPY', 'AUD', 'YYY', from]) {
        await check(p, 'getRate', from, to, 1, date)
        for (const amount of [1, -1, 0, 1032.06, 783.47])
          await check(p, 'convert', from, to, amount, date)
      }
  }
  await check(p, 'getDailyRates', 'USD', 'EUR', 1, '2024-01-01T00:00:00Z')
  await check(p, 'listSupportedCurrencies')
  await check(p, 'listSupportedCurrencies')
  await check(build({ baseUrl: origin + '/fail' }), 'getDailyRates')
  console.log(JSON.stringify({ cases, requests, responses }))
} finally {
  server.close()
}
