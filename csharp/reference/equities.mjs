import { createProvider as iex } from '@molecule/api-equity-prices-iex'
import { createProvider as alpha } from '@molecule/api-equity-prices-alpha-vantage'
import { createProvider as polygon } from '@molecule/api-equity-prices-polygon'
const Native = Date
const now = 1700000000123
globalThis.Date = class extends Native {
  constructor(...a) {
    super(...(a.length ? a : [now]))
  }
  static now() {
    return now
  }
}
const rows = []
for (const [kind, create] of Object.entries({ iex, alpha, polygon }))
  for (const mode of [
    'ok',
    'fallback',
    'empty',
    'missing',
    'limit',
    'payment',
    'invalid',
    'rejected',
    'quota',
    'bad-quote',
    'offline',
    'redirect',
  ]) {
    if (kind === 'iex' && mode === 'offline') continue
    const config = {
      apiKey: mode === 'missing' ? '' : 'demo',
      baseUrl: mode === 'fallback' ? 'https://feed.example.invalid/' : undefined,
    }
    const p = create(config)
    const symbol = 'ACME.X'
    for (const [op, args] of [
      ['getQuote', [symbol]],
      ['getFundamentals', [symbol]],
      ['searchSymbol', ['A & B']],
      ['listSupportedExchanges', []],
      ...['1d', '5d', '1m', '3m', '6m', '1y', '5y', 'max'].map((range) => [
        'getHistorical',
        [symbol, range],
      ]),
    ]) {
      const calls = []
      globalThis.fetch = async (url, options) => {
        const status = { limit: 429, payment: 402, redirect: 302, invalid: 500 }[mode] ?? 200
        const fallback = mode === 'fallback'
        let body = {}
        if (kind === 'iex') {
          if (op === 'getQuote')
            body = fallback
              ? { close: 18 }
              : {
                  symbol,
                  latestPrice: 13.5,
                  latestUpdate: now,
                  primaryExchange: 'NASDAQ',
                  currency: 'CAD',
                }
          if (op === 'getFundamentals')
            body = url.includes('/stats')
              ? { marketcap: 42, peRatio: 3, ttmEPS: 1.75, dividendYield: 5 }
              : { symbol }
          if (op === 'searchSymbol')
            body = [{ symbol, securityName: 'Acme', exchange: 'NYSE', currency: 'USD' }, {}]
          if (op === 'getHistorical')
            body = [
              { date: '2024-01-02', minute: '10:15', close: 13 },
              { close: 5 },
              { date: 'bad', close: 7 },
              { date: '2024-01-03', close: 14 },
            ]
        } else if (kind === 'alpha') {
          if (op === 'getQuote')
            body = {
              'Global Quote': {
                '01. symbol': symbol,
                '05. price': '13.50',
                '07. latest trading day': fallback ? '' : '2026-03-01',
              },
            }
          if (op === 'getFundamentals')
            body = {
              Symbol: symbol,
              MarketCapitalization: '45',
              PERatio: '3.2',
              EPS: 'None',
              DividendYield: '.025',
              Currency: 'CAD',
            }
          if (op === 'searchSymbol')
            body = {
              bestMatches: [
                { '1. symbol': symbol, '2. name': 'Acme', '4. region': 'CA', '8. currency': 'CAD' },
                {},
              ],
            }
          if (op === 'getHistorical')
            body = {
              ['Time Series (' + (url.includes('60min') ? '60min' : 'Daily') + ')']:
                Object.fromEntries(
                  Array.from({ length: 14 }, (_, i) => [
                    '2025-01-' + String(14 - i).padStart(2, '0') + (i % 2 ? ' 11:00:00' : ''),
                    { '4. close': i === 1 ? 'None' : String(i + 0.5) },
                  ]),
                ),
            }
          if (mode === 'quota') body = { Note: 'Thank you for using Alpha Vantage' }
          if (mode === 'rejected') body = { 'Error Message': 'private' }
        } else {
          if (url.includes('/last/trade/'))
            body = {
              ticker: symbol,
              results: fallback ? { p: 17 } : { p: 16, t: 1700000000000000000 },
            }
          else if (url.includes('financials'))
            body = {
              results: [
                { financials: { income_statement: { diluted_earnings_per_share: { value: 2 } } } },
              ],
            }
          else if (op === 'getFundamentals')
            body = { results: { ticker: symbol, currency_name: 'cad', market_cap: 19 } }
          else if (op === 'searchSymbol')
            body = {
              results: [
                { ticker: symbol, name: 'Acme', primary_exchange: 'NAS', currency_name: 'usd' },
                {},
              ],
            }
          else if (op === 'getHistorical')
            body = { results: [{ t: now + 5, c: 2 }, { t: now, c: 3 }, { t: 'bad', c: 4 }, {}] }
          else
            body = {
              results: [
                { mic: 'Y' },
                { acronym: 'B' },
                { operating_mic: 'B' },
                { type: 'ignore', mic: 'A' },
              ],
            }
          if (mode === 'rejected') body = { status: 'ERROR' }
          if (mode === 'quota') body.status = 'DELAYED'
        }
        if (
          mode === 'empty' ||
          (mode === 'bad-quote' && (op === 'getQuote' || url.includes('/last/trade/')))
        )
          body = {}
        calls.push({
          url,
          body,
          status,
          accept: options.headers.Accept,
          redirect: options.redirect,
        })
        if (mode === 'offline') throw Error('offline')
        return Response.json(body, { status, headers: { 'retry-after': '1.4' } })
      }
      const row = { kind, config, mode, op, args, calls }
      try {
        row.value = await p[op](...args)
      } catch (e) {
        row.error = { message: e.message, ...e.cause }
      }
      rows.push(row)
    }
  }
console.log(JSON.stringify(rows))
