import * as alpha from '@molecule/api-equity-prices-alpha-vantage'
import * as polygon from '@molecule/api-equity-prices-polygon'
import * as iex from '@molecule/api-equity-prices-iex'
const pkg = { ALPHA_VANTAGE: alpha, POLYGON: polygon, IEX: iex }[process.argv[2]]
const a = pkg === alpha,
  p = pkg === polygon
const now = 1780000000123
const Native = Date
globalThis.Date = class extends Native {
  constructor(...args) {
    super(...(args.length ? args : [now]))
  }
  static now() {
    return now
  }
}
const cases = []
let item
globalThis.fetch = async (url, { headers, redirect }) => {
  const i = item.requests.push({ url: String(url), headers, redirect }) - 1
  return new Response(JSON.stringify(item.bodies[i]), {
    status: item.status,
    headers: item.retry ? { 'Retry-After': item.retry } : {},
  })
}
async function run(method, args, bodies, status = 200, retry = null, key = 'fixture +/') {
  const provider = pkg.createProvider({ apiKey: key })
  item = { method, args, bodies, requests: [], key, status, retry }
  try {
    item.value = await provider[method](...args)
  } catch (e) {
    item.error = e.message
    item.code = e.cause?.code
    item.delay = e.cause?.retryAfterSeconds
  }
  cases.push(item)
}
await run(
  'listSupportedExchanges',
  [],
  [
    {
      results: [
        { mic: 'Y' },
        { acronym: 'A', mic: 'Q' },
        { type: 'exchange', operating_mic: 'P' },
        { type: 'other', mic: 'X' },
        { acronym: 'Y' },
        {},
      ],
    },
  ],
)
for (let n = 0; n < 24; n++) {
  const symbol = ['FOO', 'NYSE:BAR', 'A+B /é!'][n % 3]
  const price = n % 3 ? n * 0.25 : 0
  const quote = a
    ? {
        'Global Quote': {
          '05. price': String(price),
          '01. symbol': n % 2 ? 'ABC' : undefined,
          '07. latest trading day': n % 3 ? '2024-02-29' : undefined,
        },
      }
    : p
      ? {
          ticker: n % 2 ? 'ABC' : undefined,
          results: { p: price, t: n % 2 ? now * 1e6 : undefined },
          status: 'DELAYED',
        }
      : {
          latestPrice: n % 2 ? price : null,
          close: 3,
          symbol: n % 3 ? 'ABC' : undefined,
          primaryExchange: n % 2 ? 'Q' : undefined,
          currency: n % 4 ? 'EUR' : undefined,
          latestUpdate: n % 2 ? now - 123 : undefined,
        }
  await run('getQuote', [symbol], [quote])
  const match = a
    ? { '1. symbol': symbol, '2. name': 'Coffee', '4. region': 'US', '8. currency': 'USD' }
    : p
      ? { ticker: symbol, name: 'Coffee', primary_exchange: 'Q', currency_name: 'usd' }
      : { symbol, securityName: 'Coffee', exchange: 'Q', currency: 'usd' }
  const matches = [match, {}, match]
  await run(
    'searchSymbol',
    [symbol],
    [a ? { bestMatches: matches } : p ? { results: matches } : matches],
  )
  const eps = n % 3 ? n - 15 : 0
  const details = a
    ? [
        {
          Symbol: symbol,
          EPS: String(eps),
          PERatio: 'None',
          DividendYield: '0.031',
          Currency: n % 2 ? 'None' : 'USD',
          MarketCapitalization: n % 2 ? 'bad' : '1500000',
        },
      ]
    : p
      ? [
          { results: { market_cap: 5000, currency_name: 'eur' } },
          {
            results: [
              {
                financials: {
                  income_statement: {
                    basic_earnings_per_share: { value: eps },
                    diluted_earnings_per_share: n % 2 ? { value: eps * 2 } : undefined,
                  },
                },
              },
            ],
          },
          n % 4 ? quote : {},
        ]
      : [
          { symbol },
          { ttmEPS: eps, peRatio: n % 2 ? 11 : null, dividendYield: price, marketcap: 5000 },
        ]
  await run('getFundamentals', [symbol], details)
  const range = ['1d', '5d', '1m', '3m', '6m', '1y', '5y', 'max'][n % 8]
  const hourly = range.endsWith('d')
  const rows = Array.from({ length: 110 }, (_, i) => {
    const date = new Date(now - i * 86400000).toISOString().slice(0, 10)
    const close = i % 7 ? i + 0.125 : null
    return a
      ? [date + (hourly ? ' 15:00:00' : ''), { '4. close': close == null ? 'None' : String(close) }]
      : p
        ? { c: close, t: now - i * 90000 }
        : { date: i % 5 ? date : 'unknown', minute: hourly ? '15:00' : undefined, close }
  })
  await run(
    'getHistorical',
    [symbol, range],
    [
      a
        ? { [hourly ? 'Time Series (60min)' : 'Time Series (Daily)']: Object.fromEntries(rows) }
        : p
          ? { results: rows }
          : rows,
    ],
  )
}
await run('getQuote', ['ABC'], [], 200, null, '')
for (const status of [301, 401, 402, 403, 502]) await run('getQuote', ['ABC'], [{}], status)
for (const retry of [
  '0',
  '5.65',
  new Date(now + 5300).toUTCString(),
  new Date(0).toUTCString(),
  'bad',
  null,
])
  await run('getQuote', ['ABC'], [{}], 429, retry)
for (const body of [
  {},
  [],
  { 'Global Quote': { '05. price': 'None' } },
  { 'Global Quote': { '05. price': '12', '07. latest trading day': 'bad' } },
  { status: 'ERROR' },
  { Note: 'Thank you for using Alpha Vantage' },
  { Information: 'Thank you for using Alpha Vantage' },
  { 'Error Message': 'invalid' },
  { results: { p: 4, t: 1e28 } },
])
  await run('getQuote', ['ABC'], [body])
console.log(JSON.stringify({ now, cases }))
