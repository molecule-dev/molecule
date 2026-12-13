import {
  createProvider as createAlphaVantage,
  sanitizeUrl as sanitizeAlphaVantageUrl,
} from '@molecule/api-equity-prices-alpha-vantage'
import {
  createProvider as createIex,
  sanitizeUrl as sanitizeIexUrl,
} from '@molecule/api-equity-prices-iex'
import {
  createProvider as createPolygon,
  sanitizeUrl as sanitizePolygonUrl,
} from '@molecule/api-equity-prices-polygon'

const RealDate = Date
const NOW = RealDate.parse('2026-04-30T20:00:00.000Z')

class FixedDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) {
      super(NOW)
    } else {
      super(...args)
    }
  }
  static now() {
    return NOW
  }
}
globalThis.Date = FixedDate

const makeResponse = (spec) => {
  if (spec.networkError) {
    return Promise.reject(new TypeError('fetch failed: ECONNREFUSED'))
  }
  const status = spec.status ?? 200
  const headers = new Headers(spec.headers ?? {})
  const text = spec.rawBody !== undefined ? spec.rawBody : JSON.stringify(spec.body ?? {})
  return Promise.resolve(new Response(text, { status, headers }))
}

const makeDailySeries = (count) => {
  const series = {}
  for (let i = count - 1; i >= 0; i -= 1) {
    const day = String(i + 1).padStart(2, '0')
    series[`2026-04-${day}`] = { '4. close': `${100 + i}.0000` }
  }
  return series
}

const makeIntradaySeries = (count) => {
  const series = {}
  for (let i = count - 1; i >= 0; i -= 1) {
    const hour = String(8 + i).padStart(2, '0')
    series[`2026-04-30 ${hour}:00:00`] = { '4. close': `${180 + i}.2500` }
  }
  return series
}

const makePolygonAggs = (count) => {
  const results = []
  for (let i = 0; i < count; i += 1) {
    const day = String(i + 1).padStart(2, '0')
    results.push({
      c: 100 + i,
      t: RealDate.parse(`2026-04-${day}T00:00:00Z`),
    })
  }
  return results
}

const avGlobalQuote = {
  'Global Quote': {
    '01. symbol': 'AAPL',
    '05. price': '189.4200',
    '07. latest trading day': '2026-04-30',
  },
}

const avDailySeries = {
  'Time Series (Daily)': {
    '2026-04-30': { '4. close': '189.4200' },
    '2026-04-29': { '4. close': '188.0500' },
    '2026-04-28': { '4. close': '185.9000' },
    '2026-04-27': { '4. close': 'None' },
    'bad-date': { '4. close': '180.0000' },
  },
}

const avIntradaySeries = {
  'Time Series (60min)': makeIntradaySeries(10),
}

const avSearchFixture = {
  bestMatches: [
    {
      '1. symbol': 'AAPL',
      '2. name': 'Apple Inc',
      '4. region': 'United States',
      '8. currency': 'USD',
    },
    { '1. symbol': 'AAPL.MX', '2. name': 'Apple Inc', '4. region': 'Mexico', '8. currency': 'MXN' },
    { '1. symbol': 'NO_REGION', '2. name': 'Minimal Corp', '4. region': '', '8. currency': '' },
    { '1. symbol': 'NONAME' },
    { '2. name': 'Missing Symbol' },
  ],
}

const avOverviewFixture = {
  Symbol: 'AAPL',
  Currency: 'USD',
  MarketCapitalization: '2950000000000',
  PERatio: '31.42',
  EPS: '6.03',
  DividendYield: '0.0046',
}

const iexQuoteFixture = {
  symbol: 'AAPL',
  latestPrice: 189.42,
  close: 188.05,
  currency: 'USD',
  latestUpdate: 1_745_000_000_000,
  primaryExchange: 'NASDAQ',
}

const iexDailyFixture = [
  { date: '2026-04-28', close: 185.9 },
  { date: '2026-04-29' },
  { close: 187.0 },
  { date: 'invalid-date', close: 187.5 },
  { date: '2026-04-30', close: 189.42 },
]

const iexIntradayFixture = [
  { date: '2026-04-30', minute: '14:00', close: 188.75 },
  { date: '2026-04-30', minute: '15:00', close: 189.1 },
  { date: '2026-04-30', minute: '16:00', close: 189.42 },
]

const iexSearchFixture = [
  { symbol: 'AAPL', securityName: 'Apple Inc', exchange: 'NASDAQ', currency: 'USD' },
  { symbol: 'AAPL.MX', securityName: 'Apple Inc', exchange: 'MEX', currency: 'MXN' },
  { symbol: 'MIN', securityName: 'Minimal Corp' },
  { symbol: 'NONAME' },
  { securityName: 'Lonely Corp' },
]

const polygonLastTrade = {
  status: 'OK',
  ticker: 'AAPL',
  results: {
    p: 189.42,
    t: RealDate.parse('2026-04-30T20:00:00Z') * 1_000_000,
    x: 11,
  },
}

const polygonAggs = {
  status: 'OK',
  ticker: 'AAPL',
  results: [
    { c: 189.42, t: RealDate.parse('2026-04-30T00:00:00Z') },
    { c: 185.9, t: RealDate.parse('2026-04-28T00:00:00Z') },
    { c: 188.05, t: RealDate.parse('2026-04-29T00:00:00Z') },
    { t: RealDate.parse('2026-04-27T00:00:00Z') },
    { c: 184.0 },
  ],
}

const polygonTickers = {
  status: 'OK',
  results: [
    { ticker: 'AAPL', name: 'Apple Inc.', primary_exchange: 'XNAS', currency_name: 'usd' },
    {
      ticker: 'AAPL.MX',
      name: 'Apple Inc. (Mexico)',
      primary_exchange: 'XMEX',
      currency_name: 'mxn',
    },
    { ticker: 'MIN', name: 'Minimal Corp' },
    { ticker: 'NONAME' },
    { name: 'Missing Ticker' },
  ],
}

const polygonDetails = {
  status: 'OK',
  results: {
    ticker: 'AAPL',
    market_cap: 2_950_000_000_000,
    currency_name: 'usd',
  },
}

const polygonFinancials = {
  status: 'OK',
  results: [
    {
      financials: {
        income_statement: {
          basic_earnings_per_share: { value: 6.21 },
          diluted_earnings_per_share: { value: 6.03 },
        },
      },
    },
  ],
}

const polygonExchanges = {
  status: 'OK',
  results: [
    { acronym: 'NASDAQ', mic: 'XNAS', operating_mic: 'XNAS', type: 'exchange' },
    { acronym: 'NYSE', mic: 'XNYS', operating_mic: 'XNYS', type: 'exchange' },
    { acronym: 'AMEX', mic: 'XASE', operating_mic: 'XNYS', type: 'exchange' },
    { acronym: 'NASDAQ', mic: 'XNAS', operating_mic: 'XNAS', type: 'exchange' },
    { mic: 'XCHI', operating_mic: 'XNYS', type: 'exchange' },
    { operating_mic: 'XOPM' },
    { acronym: '', mic: 'XEMPTY', type: 'exchange' },
    { mic: 'FINY', type: 'TRF' },
  ],
}

const scenarios = {
  'alpha-vantage': {
    factory: createAlphaVantage,
    defaultConfig: { apiKey: 'av-secret-key', baseUrl: 'https://av.example.test' },
    sanitizeInputs: [
      'https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=AAPL&apikey=secret-token',
      'https://www.alphavantage.co/query?apikey=secret&function=GLOBAL_QUOTE',
      'https://www.alphavantage.co/query?APIKEY=secret&symbol=AAPL',
      'https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=AAPL',
    ],
    sanitizeFn: sanitizeAlphaVantageUrl,
    cases: [
      { id: 'quote-ok', method: 'getQuote', args: ['AAPL'], responses: [{ body: avGlobalQuote }] },
      {
        id: 'quote-fallbacks',
        method: 'getQuote',
        args: ['MSFT'],
        responses: [{ body: { 'Global Quote': { '01. symbol': '', '05. price': '420.0000' } } }],
      },
      {
        id: 'quote-rate-limit-note',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [
          {
            body: {
              Note: 'Thank you for using Alpha Vantage! Our standard API call frequency is 5 calls per minute.',
            },
          },
        ],
      },
      {
        id: 'quote-rate-limit-info',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [
          {
            body: {
              Information: 'Thank you for using Alpha Vantage! Standard rate limit reached.',
            },
          },
        ],
      },
      {
        id: 'quote-empty',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: { 'Global Quote': {} } }],
      },
      {
        id: 'quote-non-numeric-price',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [
          {
            body: {
              'Global Quote': {
                '01. symbol': 'AAPL',
                '05. price': 'None',
                '07. latest trading day': '2026-04-30',
              },
            },
          },
        ],
      },
      {
        id: 'quote-invalid-ts',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [
          {
            body: {
              'Global Quote': {
                '01. symbol': 'AAPL',
                '05. price': '189.42',
                '07. latest trading day': 'not-a-date',
              },
            },
          },
        ],
      },
      {
        id: 'quote-error-message',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: { 'Error Message': 'Invalid API call.' } }],
      },
      {
        id: 'quote-zero-price',
        method: 'getQuote',
        args: ['ZERO'],
        responses: [
          {
            body: {
              'Global Quote': {
                '01. symbol': 'ZERO',
                '05. price': '0',
                '07. latest trading day': '2026-04-30',
              },
            },
          },
        ],
      },
      {
        id: 'quote-http-302',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 302, body: {} }],
      },
      {
        id: 'quote-http-429',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 429, body: {} }],
      },
      {
        id: 'quote-http-302',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 302, body: {} }],
      },
      {
        id: 'quote-http-500',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 500, body: {} }],
      },
      {
        id: 'quote-invalid-array-body',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: [] }],
      },
      {
        id: 'quote-invalid-json',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ rawBody: 'not-json' }],
      },
      {
        id: 'quote-network-error',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ networkError: true }],
      },
      {
        id: 'historical-1m',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: avDailySeries }],
      },
      {
        id: 'historical-1m-slice',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: { 'Time Series (Daily)': makeDailySeries(30) } }],
      },
      {
        id: 'historical-3m',
        method: 'getHistorical',
        args: ['AAPL', '3m'],
        responses: [{ body: avDailySeries }],
      },
      {
        id: 'historical-6m',
        method: 'getHistorical',
        args: ['AAPL', '6m'],
        responses: [{ body: avDailySeries }],
      },
      {
        id: 'historical-1y',
        method: 'getHistorical',
        args: ['AAPL', '1y'],
        responses: [{ body: avDailySeries }],
      },
      {
        id: 'historical-5y',
        method: 'getHistorical',
        args: ['AAPL', '5y'],
        responses: [{ body: avDailySeries }],
      },
      {
        id: 'historical-max',
        method: 'getHistorical',
        args: ['AAPL', 'max'],
        responses: [{ body: avDailySeries }],
      },
      {
        id: 'historical-1d-intraday',
        method: 'getHistorical',
        args: ['AAPL', '1d'],
        responses: [{ body: avIntradaySeries }],
      },
      {
        id: 'historical-5d-intraday',
        method: 'getHistorical',
        args: ['AAPL', '5d'],
        responses: [{ body: avIntradaySeries }],
      },
      {
        id: 'historical-daily-missing',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: {} }],
      },
      {
        id: 'historical-intraday-missing',
        method: 'getHistorical',
        args: ['AAPL', '1d'],
        responses: [{ body: {} }],
      },
      {
        id: 'search-ok',
        method: 'searchSymbol',
        args: ['apple inc'],
        responses: [{ body: avSearchFixture }],
      },
      {
        id: 'search-empty',
        method: 'searchSymbol',
        args: ['zzz'],
        responses: [{ body: { bestMatches: [] } }],
      },
      { id: 'search-missing', method: 'searchSymbol', args: ['zzz'], responses: [{ body: {} }] },
      {
        id: 'fundamentals-ok',
        method: 'getFundamentals',
        args: ['AAPL'],
        responses: [{ body: avOverviewFixture }],
      },
      {
        id: 'fundamentals-none',
        method: 'getFundamentals',
        args: ['XYZ'],
        responses: [
          {
            body: {
              Symbol: '',
              Currency: 'None',
              MarketCapitalization: 'None',
              PERatio: 'None',
              EPS: 'None',
              DividendYield: 'None',
            },
          },
        ],
      },
      { id: 'exchanges-static', method: 'listSupportedExchanges', args: [], responses: [] },
      {
        id: 'custom-baseurl-slashes',
        config: { apiKey: 'av-secret-key', baseUrl: 'https://proxy.example/av///' },
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: avGlobalQuote }],
      },
      {
        id: 'missing-api-key',
        config: {},
        clearEnv: ['ALPHA_VANTAGE_API_KEY'],
        method: 'getQuote',
        args: ['AAPL'],
        responses: [],
      },
      {
        id: 'exchanges-without-key',
        config: {},
        clearEnv: ['ALPHA_VANTAGE_API_KEY'],
        method: 'listSupportedExchanges',
        args: [],
        responses: [],
      },
    ],
  },
  iex: {
    factory: createIex,
    defaultConfig: { apiKey: 'iex-secret-token', baseUrl: 'https://iex.example.test/stable' },
    sanitizeInputs: [
      'https://cloud.iexapis.com/stable/stock/AAPL/quote?token=secret-token',
      'https://cloud.iexapis.com/stable/stock/AAPL/chart/1m?token=secret&foo=bar',
      'https://cloud.iexapis.com/stable/stock/AAPL/quote?foo=1&TOKEN=secret',
      'https://cloud.iexapis.com/stable/stock/AAPL/quote',
    ],
    sanitizeFn: sanitizeIexUrl,
    cases: [
      {
        id: 'quote-ok',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: iexQuoteFixture }],
      },
      {
        id: 'quote-close-fallback',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: { close: 188.05 } }],
      },
      {
        id: 'quote-zero-latest-price',
        method: 'getQuote',
        args: ['BRK/B'],
        responses: [
          {
            body: {
              symbol: 'BRK/B',
              latestPrice: 0,
              close: 100,
              currency: 'USD',
              latestUpdate: 1_745_000_000_000,
            },
          },
        ],
      },
      {
        id: 'quote-no-price',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: { symbol: 'AAPL', currency: 'USD' } }],
      },
      {
        id: 'quote-http-402',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 402, body: {} }],
      },
      {
        id: 'quote-http-302',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 302, body: {} }],
      },
      {
        id: 'quote-http-500',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 500, body: {} }],
      },
      {
        id: 'historical-1m',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: iexDailyFixture }],
      },
      {
        id: 'historical-1d',
        method: 'getHistorical',
        args: ['AAPL', '1d'],
        responses: [{ body: iexIntradayFixture }],
      },
      {
        id: 'historical-5d',
        method: 'getHistorical',
        args: ['AAPL', '5d'],
        responses: [{ body: iexDailyFixture }],
      },
      {
        id: 'historical-3m',
        method: 'getHistorical',
        args: ['AAPL', '3m'],
        responses: [{ body: iexDailyFixture }],
      },
      {
        id: 'historical-6m',
        method: 'getHistorical',
        args: ['AAPL', '6m'],
        responses: [{ body: iexDailyFixture }],
      },
      {
        id: 'historical-1y',
        method: 'getHistorical',
        args: ['AAPL', '1y'],
        responses: [{ body: iexDailyFixture }],
      },
      {
        id: 'historical-5y',
        method: 'getHistorical',
        args: ['AAPL', '5y'],
        responses: [{ body: iexDailyFixture }],
      },
      {
        id: 'historical-max',
        method: 'getHistorical',
        args: ['AAPL', 'max'],
        responses: [{ body: iexDailyFixture }],
      },
      {
        id: 'historical-non-array',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: {} }],
      },
      {
        id: 'historical-http-402',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ status: 402, body: {} }],
      },
      {
        id: 'search-ok',
        method: 'searchSymbol',
        args: ['apple inc'],
        responses: [{ body: iexSearchFixture }],
      },
      { id: 'search-empty', method: 'searchSymbol', args: ['zzz'], responses: [{ body: [] }] },
      { id: 'search-non-array', method: 'searchSymbol', args: ['zzz'], responses: [{ body: {} }] },
      {
        id: 'fundamentals-ok',
        method: 'getFundamentals',
        args: ['AAPL'],
        responses: [
          { body: { symbol: 'AAPL', companyName: 'Apple Inc' } },
          {
            body: {
              marketcap: 2_950_000_000_000,
              peRatio: 31.42,
              ttmEPS: 6.03,
              dividendYield: 0.46,
            },
          },
        ],
      },
      {
        id: 'fundamentals-missing-fields',
        method: 'getFundamentals',
        args: ['XYZ'],
        responses: [{ body: {} }, { body: {} }],
      },
      { id: 'exchanges-static', method: 'listSupportedExchanges', args: [], responses: [] },
      {
        id: 'custom-baseurl-trailing-slash',
        config: { apiKey: 'iex-secret-token', baseUrl: 'https://sandbox.iexapis.com/stable/' },
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: iexQuoteFixture }],
      },
      {
        id: 'missing-api-key',
        config: {},
        clearEnv: ['IEX_API_KEY'],
        method: 'getQuote',
        args: ['AAPL'],
        responses: [],
      },
      {
        id: 'exchanges-without-key',
        config: {},
        clearEnv: ['IEX_API_KEY'],
        method: 'listSupportedExchanges',
        args: [],
        responses: [],
      },
    ],
  },
  polygon: {
    factory: createPolygon,
    defaultConfig: { apiKey: 'poly-secret-key', baseUrl: 'https://polygon.example.test' },
    sanitizeInputs: [
      'https://api.polygon.io/v2/last/trade/AAPL?apiKey=secret-token',
      'https://api.polygon.io/v3/reference/tickers?search=apple&apiKey=secret&limit=10',
      'https://api.polygon.io/v2/last/trade/AAPL?APIKEY=secret',
      'https://api.polygon.io/v2/last/trade/AAPL?foo=bar',
    ],
    sanitizeFn: sanitizePolygonUrl,
    cases: [
      {
        id: 'quote-ok',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: polygonLastTrade }],
      },
      {
        id: 'quote-delayed-fallbacks',
        method: 'getQuote',
        args: ['BRK.B'],
        responses: [{ body: { status: 'DELAYED', results: { p: 412.5 } } }],
      },
      {
        id: 'quote-missing-results',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: { status: 'OK', ticker: 'AAPL' } }],
      },
      {
        id: 'quote-invalid-ts',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: { status: 'OK', ticker: 'AAPL', results: { p: 189.42, t: 1e25 } } }],
      },
      {
        id: 'quote-status-error',
        method: 'getQuote',
        args: ['XYZ'],
        responses: [{ body: { status: 'ERROR', error: 'Unknown ticker XYZ' } }],
      },
      {
        id: 'quote-429-retry-int',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 429, body: {}, headers: { 'Retry-After': '60' } }],
      },
      {
        id: 'quote-429-retry-decimal',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 429, body: {}, headers: { 'Retry-After': '19.7' } }],
      },
      {
        id: 'quote-429-retry-http-date',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [
          {
            status: 429,
            body: {},
            headers: { 'Retry-After': new RealDate(NOW + 30_000).toUTCString() },
          },
        ],
      },
      {
        id: 'quote-429-retry-past-date',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [
          {
            status: 429,
            body: {},
            headers: { 'Retry-After': new RealDate(NOW - 30_000).toUTCString() },
          },
        ],
      },
      {
        id: 'quote-429-no-header',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 429, body: {} }],
      },
      {
        id: 'quote-http-302',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 302, body: {} }],
      },
      {
        id: 'quote-http-500',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ status: 500, body: {} }],
      },
      {
        id: 'quote-invalid-array-body',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: [] }],
      },
      {
        id: 'quote-invalid-json',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ rawBody: '{bad' }],
      },
      {
        id: 'quote-network-error',
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ networkError: true }],
      },
      {
        id: 'historical-1m',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-1m-slice',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: { status: 'OK', results: makePolygonAggs(30) } }],
      },
      {
        id: 'historical-1d',
        method: 'getHistorical',
        args: ['AAPL', '1d'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-5d',
        method: 'getHistorical',
        args: ['AAPL', '5d'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-3m',
        method: 'getHistorical',
        args: ['AAPL', '3m'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-6m',
        method: 'getHistorical',
        args: ['AAPL', '6m'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-1y',
        method: 'getHistorical',
        args: ['AAPL', '1y'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-5y',
        method: 'getHistorical',
        args: ['AAPL', '5y'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-max',
        method: 'getHistorical',
        args: ['AAPL', 'max'],
        responses: [{ body: polygonAggs }],
      },
      {
        id: 'historical-missing',
        method: 'getHistorical',
        args: ['AAPL', '1m'],
        responses: [{ body: { status: 'OK' } }],
      },
      {
        id: 'search-ok',
        method: 'searchSymbol',
        args: ['apple inc'],
        responses: [{ body: polygonTickers }],
      },
      {
        id: 'search-empty',
        method: 'searchSymbol',
        args: ['zzz'],
        responses: [{ body: { status: 'OK', results: [] } }],
      },
      {
        id: 'fundamentals-ok',
        method: 'getFundamentals',
        args: ['AAPL'],
        responses: [
          { body: polygonDetails },
          { body: polygonFinancials },
          { body: polygonLastTrade },
        ],
      },
      {
        id: 'fundamentals-basic-eps',
        method: 'getFundamentals',
        args: ['AAPL'],
        responses: [
          { body: polygonDetails },
          {
            body: {
              status: 'OK',
              results: [
                { financials: { income_statement: { basic_earnings_per_share: { value: 6.21 } } } },
              ],
            },
          },
          { body: polygonLastTrade },
        ],
      },
      {
        id: 'fundamentals-quote-fails',
        method: 'getFundamentals',
        args: ['AAPL'],
        responses: [
          { body: polygonDetails },
          { body: polygonFinancials },
          { status: 500, body: {} },
        ],
      },
      {
        id: 'fundamentals-no-financials',
        method: 'getFundamentals',
        args: ['AAPL'],
        responses: [
          { body: polygonDetails },
          { body: { status: 'OK', results: [] } },
          { body: polygonLastTrade },
        ],
      },
      {
        id: 'fundamentals-zero-eps',
        method: 'getFundamentals',
        args: ['AAPL'],
        responses: [
          { body: polygonDetails },
          {
            body: {
              status: 'OK',
              results: [
                { financials: { income_statement: { diluted_earnings_per_share: { value: 0 } } } },
              ],
            },
          },
          { body: polygonLastTrade },
        ],
      },
      {
        id: 'exchanges-ok',
        method: 'listSupportedExchanges',
        args: [],
        responses: [{ body: polygonExchanges }],
      },
      {
        id: 'exchanges-missing',
        method: 'listSupportedExchanges',
        args: [],
        responses: [{ body: { status: 'OK' } }],
      },
      {
        id: 'custom-baseurl-slashes',
        config: { apiKey: 'poly-secret-key', baseUrl: 'https://proxy.example/polygon///' },
        method: 'getQuote',
        args: ['AAPL'],
        responses: [{ body: polygonLastTrade }],
      },
      {
        id: 'missing-api-key-quote',
        config: {},
        clearEnv: ['POLYGON_API_KEY'],
        method: 'getQuote',
        args: ['AAPL'],
        responses: [],
      },
      {
        id: 'missing-api-key-exchanges',
        config: {},
        clearEnv: ['POLYGON_API_KEY'],
        method: 'listSupportedExchanges',
        args: [],
        responses: [],
      },
    ],
  },
}

const out = { now: NOW, providers: {} }

for (const [slug, spec] of Object.entries(scenarios)) {
  const sanitized = spec.sanitizeInputs.map((input) => ({
    input,
    output: spec.sanitizeFn(input),
  }))
  const cases = []
  for (const item of spec.cases) {
    const savedEnv = {}
    for (const key of item.clearEnv ?? []) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    const config = item.config ?? spec.defaultConfig
    const provider = spec.factory(config)
    const requests = []
    let cursor = 0
    globalThis.fetch = async (url, init = {}) => {
      requests.push({
        method: (init.method ?? 'GET').toUpperCase(),
        url: String(url),
        headers: init.headers ?? {},
        redirect: init.redirect ?? 'follow',
      })
      const resp = item.responses[cursor++]
      if (!resp) {
        throw new Error(`Unexpected fetch #${cursor} for ${slug}/${item.id}: ${url}`)
      }
      return makeResponse(resp)
    }
    const normalizedResponses = item.responses.map((spec) =>
      spec.networkError
        ? { networkError: true }
        : {
            status: spec.status ?? 200,
            headers: spec.headers ?? {},
            rawBody: spec.rawBody !== undefined ? spec.rawBody : JSON.stringify(spec.body ?? {}),
          },
    )
    const record = {
      id: item.id,
      config,
      clearEnv: item.clearEnv ?? [],
      method: item.method,
      args: item.args,
      responses: normalizedResponses,
      requests,
    }
    try {
      record.result = await provider[item.method](...item.args)
    } catch (error) {
      record.error = {
        message: error.message,
        cause: error.cause ?? null,
      }
    } finally {
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = val
        }
      }
    }
    cases.push(record)
  }
  out.providers[slug] = { sanitized, cases }
}

console.log(JSON.stringify(out))
