import * as alpha from '@molecule/api-equity-prices-alpha-vantage'
import * as iex from '@molecule/api-equity-prices-iex'
import * as polygon from '@molecule/api-equity-prices-polygon'
const now = '2026-03-10T12:30:01.123Z'
const RealDate = Date
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [now]))
  }
  static now() {
    return RealDate.parse(now)
  }
}
const symbol = 'A+B /D'
const q = 'getQuote',
  f = 'getFundamentals',
  s = 'searchSymbol',
  l = 'listSupportedExchanges',
  h = 'getHistorical'
const common = [
  [q, [symbol], [{}]],
  [q, [symbol], [{}], 402],
  [q, [symbol], [{}], 503],
  [q, [symbol], [{}], 429],
  [q, [symbol], [{}], 200, ''],
]
const ranges = ['1d', '5d', '1m', '3m', '6m', '1y', '5y', 'max']
const series = Object.fromEntries(
  Array.from({ length: 26 }, (_, i) => [
    `2026-01-${String(i + 1).padStart(2, '0')}`,
    { '4. close': String(i) },
  ]),
)
const daily = {
  'Time Series (Daily)': { ...series, bad: { '4. close': '52' } },
  'Time Series (60min)': {
    '2026-01-03 14:06:01': { '4. close': '22' },
    '2026-01-03 15:06:01': { '4. close': 'None' },
  },
}
const quote = { results: { p: 65, t: 1773117001123000000 }, ticker: 'XYZ', status: 'DELAYED' }
const details = { results: { ticker: 'XYZ', currency_name: 'eur', market_cap: 23 } }
const financials = {
  results: [{ financials: { income_statement: { basic_earnings_per_share: { value: 5 } } } }],
}
const fixtures = {
  alpha: [
    [
      q,
      [symbol],
      [
        {
          'Global Quote': {
            '01. symbol': 'XYZ',
            '05. price': '0.01',
            '07. latest trading day': '2026-02-04',
          },
        },
      ],
    ],
    [q, [symbol], [{ 'Global Quote': { '05. price': '11', '07. latest trading day': 'bad' } }]],
    [q, [symbol], [{ 'Global Quote': { '05. price': 'None' } }]],
    [q, [symbol], [{ Note: 'Thank you for using Alpha Vantage!' }]],
    [q, [symbol], [{ Information: 'Thank you for using Alpha Vantage!' }]],
    [q, [symbol], [{ 'Error Message': 'private' }]],
    [q, [symbol], [[]]],
    [
      s,
      [symbol],
      [
        {
          bestMatches: [
            { '1. symbol': 'ABC', '2. name': 'A Corp', '4. region': 'US', '8. currency': 'EUR' },
            {},
          ],
        },
      ],
    ],
    [
      f,
      [symbol],
      [
        {
          Symbol: 'ABC',
          MarketCapitalization: '999',
          PERatio: 'None',
          EPS: '0',
          DividendYield: '0.3',
          Currency: 'EUR',
        },
      ],
    ],
    [f, [symbol], [{}]],
    [l, [], []],
    ...ranges.map((r) => [h, [symbol, r], [daily]]),
  ],
  iex: [
    [
      q,
      [symbol],
      [
        {
          symbol: 'XYZ',
          latestPrice: 0,
          close: 2,
          latestUpdate: 1234567890123,
          primaryExchange: 'X',
          currency: 'EUR',
        },
      ],
    ],
    [q, [symbol], [{ close: 10 }]],
    [
      f,
      [symbol],
      [{ symbol: 'XYZ' }, { marketcap: 1234, peRatio: 12, ttmEPS: 1.55, dividendYield: 5 }],
    ],
    [
      s,
      [symbol],
      [[{ symbol: 'ABC', securityName: 'A Corp', exchange: 'EU', currency: 'EUR' }, {}]],
    ],
    [l, [], []],
    ...ranges.map((r) => [
      h,
      [symbol, r],
      [
        [
          { date: '2026-01-01', close: 1 },
          { date: '2026-01-02', minute: '10:23', close: 3 },
          { date: 'invalid', close: 4 },
          { close: 5 },
          {},
        ],
      ],
    ]),
  ],
  polygon: [
    [q, [symbol], [quote]],
    [q, [symbol], [{ status: 'ERROR' }]],
    [q, [symbol], [[]]],
    [f, [symbol], [details, financials, quote]],
    [f, [symbol], [details, financials, {}]],
    [
      s,
      [symbol],
      [
        {
          results: [
            { ticker: 'ABC', name: 'A Corp', primary_exchange: 'X', currency_name: 'usd' },
            {},
          ],
        },
      ],
    ],
    [
      l,
      [],
      [
        {
          results: [
            { mic: 'BB' },
            { mic: 'BB' },
            { acronym: 'AA' },
            { operating_mic: 'AB' },
            { type: 'other', mic: 'XX' },
          ],
        },
      ],
    ],
    ...ranges.map((r) => [
      h,
      [symbol, r],
      [{ results: [{ t: 2000, c: 1 }, { t: 1000, c: 0 }, { t: 1, c: null }, null] }],
    ]),
  ],
}
const result = {}
for (const [kind, module] of Object.entries({ alpha, iex, polygon })) {
  result[kind] = []
  for (const [method, args, bodies, status = 200, apiKey = 'sample +/id'] of [
    ...fixtures[kind],
    ...common,
  ]) {
    const calls = []
    globalThis.fetch = async (url, { headers, redirect }) => {
      const body = bodies[calls.length]
      calls.push([url, headers, redirect])
      return new Response(JSON.stringify(body), { status, headers: { 'retry-after': '3.2' } })
    }
    const sample = { method, args, bodies, status, apiKey, calls }
    try {
      sample.value = await module.createProvider({ apiKey, timeout: 1450 })[method](...args)
    } catch (e) {
      sample.error = { message: e.message, details: e.cause }
    }
    result[kind].push(sample)
  }
}
console.log(JSON.stringify({ now, result }))
