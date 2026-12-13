const kind = process.argv[2]
const { createProvider, sanitizeUrl } = await import('@molecule/api-equity-prices-' + kind)
const symbol = 'A+B'
const baseUrl = 'http://localhost'
const provider = createProvider({ baseUrl, apiKey: 'fixture' })
const rows = []
async function run(op, args, body, status = 200, instance = provider) {
  const requests = []
  const row = { op, args, requests }
  globalThis.fetch = async (input) => {
    const url = new URL(input)
    const response = typeof body === 'function' ? body(url.pathname) : body
    const code = response === null ? 404 : status
    requests.push({
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      status: code,
      body: response,
    })
    return Response.json(response, { status: code, headers: { 'retry-after': '3.5' } })
  }
  try {
    row.value = await instance[op](...args)
  } catch (e) {
    row.error = { message: e.message, ...e.cause }
  }
  rows.push(row)
}
const av = kind === 'alpha-vantage'
const iex = kind === 'iex'
const trade = {
  symbol,
  latestPrice: 42,
  latestUpdate: 1700000000000,
  primaryExchange: 'NASDAQ',
  status: 'DELAYED',
  ticker: symbol,
  results: { p: 42, t: 1700000000000000000 },
  'Global Quote': {
    '01. symbol': symbol,
    '05. price': '42',
    '07. latest trading day': '2024-01-03',
  },
}
await run('getQuote', [symbol], trade)
await run('getQuote', [symbol], {})
for (const n of [402, 429, 500]) await run('getQuote', [symbol], {}, n)
await run('getQuote', [symbol], {}, 200, createProvider({ apiKey: '', baseUrl }))
rows.at(-1).missing = true
const daily = Object.fromEntries(
  Array.from({ length: 28 }, (_, i) => [
    '2024-02-' + String(i + 1).padStart(2, '0'),
    { '4. close': i === 26 ? 'None' : String(i + 0.5) },
  ]).reverse(),
)
const history = av
  ? {
      'Time Series (Daily)': daily,
      'Time Series (60min)': {
        '2024-02-01 09:00:00': { '4. close': '100' },
        bad: { '4. close': '4' },
      },
    }
  : iex
    ? [
        { date: '2022-03-01', close: 7 },
        { date: '2022-03-01', minute: '10:30', close: 0 },
        { close: 5 },
        { date: 'bad', close: 2 },
      ]
    : { results: [{ t: 1700000000000, c: 3 }, { t: 1600000000000, c: 4 }, { t: 4 }, {}] }
for (const range of ['1d', '5d', '1m', '3m', '6m', '1y', '5y', 'max'])
  await run('getHistorical', [symbol, range], history)
await run('getHistorical', [symbol, '1d'], {})
const matches = [
  {
    ticker: symbol,
    name: 'Stock',
    currency_name: 'usd',
    primary_exchange: 'X',
    securityName: 'Stock',
    symbol,
    exchange: 'X',
    currency: 'USD',
    '1. symbol': symbol,
    '2. name': 'Stock',
    '4. region': 'US',
    '8. currency': 'USD',
  },
  {},
]
await run(
  'searchSymbol',
  ['Example Stock'],
  iex ? matches : { results: matches, bestMatches: matches },
)
await run('searchSymbol', ['empty'], {})
const fundamentals = (path) => {
  if (path.includes('/last/trade')) return trade
  if (path.includes('financials'))
    return {
      results: [{ financials: { income_statement: { diluted_earnings_per_share: { value: 3 } } } }],
    }
  return {
    symbol,
    marketcap: 1234,
    peRatio: 14,
    dividendYield: 3,
    ttmEPS: 3,
    results: { market_cap: 1234, currency_name: 'usd', ticker: symbol },
    MarketCapitalization: '1234',
    Currency: 'EUR',
    PERatio: '14',
    DividendYield: '0.03',
    EPS: 'None',
  }
}
await run('getFundamentals', [symbol], fundamentals)
await run('getFundamentals', [symbol], (p) => (p.includes('/last/trade') ? null : fundamentals(p)))
await run('listSupportedExchanges', [], {
  results: [{ mic: 'Y' }, { acronym: 'A' }, { operating_mic: 'A' }, { mic: 'B', type: 'market' }],
})
if (av) {
  for (const b of [
    { Note: 'Thank you for using Alpha Vantage' },
    { Information: 'thank you for using Alpha Vantage' },
    { 'Error Message': 'private' },
    { 'Global Quote': { '05. price': 'None' } },
    { 'Global Quote': { '05. price': '1', '07. latest trading day': 'invalid' } },
    [],
  ])
    await run('getQuote', [symbol], b)
}
if (kind === 'polygon') await run('getQuote', [symbol], { status: 'ERROR' })
const url = baseUrl + '/?a=1&' + (iex ? 'TOKEN' : 'ApiKey') + '=fixture&foo=1'
console.log(JSON.stringify({ rows, url, sanitized: sanitizeUrl(url) }))
