import { createProvider as coingecko } from '@molecule/api-crypto-prices-coingecko'
import { createProvider as coinmarketcap } from '@molecule/api-crypto-prices-coinmarketcap'
const now = Date.parse('2026-03-10T00:00:00.000Z')
Date.now = () => now
const last_updated = new Date(now).toISOString()
const coin = {
  id: 1,
  symbol: 'BTC',
  name: 'Bitcoin',
  last_updated,
  cmc_rank: 1,
  circulating_supply: 500,
  quote: { USD: { price: 3025, market_cap: 1999, percent_change_24h: -3 } },
}
const gecko = {
  id: 'bitcoin',
  symbol: 'btc',
  name: 'Bitcoin',
  last_updated,
  current_price: 3025,
  market_cap_rank: 1,
  price_change_percentage_24h: null,
}
const samples = {
  coingecko: [
    ['listCoins', [], [gecko]],
    ['listCoins', [{ page: 2, limit: 2, order: 'market-cap-asc', vsCurrency: 'eur' }], [gecko]],
    [
      'getPrice',
      ['bitcoin'],
      { bitcoin: { usd: 3025, usd_24h_change: 0, last_updated_at: now / 1000 } },
    ],
    [
      'getHistorical',
      ['btc/test', 7],
      {
        prices: [
          [now - 600, 12],
          [now, 0],
        ],
      },
    ],
    ['listSupportedSymbols', [], [gecko]],
    [
      'getMarketStats',
      ['bitcoin'],
      {
        market_data: { current_price: { usd: 3025 }, market_cap: { usd: 12000 }, total_supply: 0 },
        last_updated,
      },
    ],
    ['getPrice', ['unknown'], {}],
    ['getPrice', ['btc'], { btc: {} }],
    ['getMarketStats', ['btc'], {}],
  ],
  coinmarketcap: [
    ['listCoins', [], { data: [coin] }],
    [
      'listCoins',
      [{ page: 3, limit: 7, order: 'market-cap-asc', vsCurrency: 'eur' }],
      { data: [coin] },
    ],
    ['getPrice', ['btc'], { data: { BTC: [coin] } }],
    [
      'getHistorical',
      ['1', 7],
      {
        data: {
          1: {
            quotes: [
              { timestamp: last_updated, quote: coin.quote },
              { timestamp: last_updated, quote: {} },
            ],
          },
        },
      },
    ],
    ['getHistorical', ['BTC', 'max'], { data: {} }],
    ['listSupportedSymbols', [], { data: [coin] }],
    ['getMarketStats', ['1'], { data: { 1: coin } }],
    ['getPrice', ['unknown'], { data: {} }],
    ['getPrice', ['btc', 'eur'], { data: { BTC: coin } }],
    ['getMarketStats', ['unknown'], { data: {} }],
  ],
}
const results = {}
for (const [kind, factory] of Object.entries({ coingecko, coinmarketcap })) {
  const provider = factory({ baseUrl: 'https://example.test', apiKey: 'testing' })
  const cases = []
  for (const [method, args, body, status = 200] of [
    ...samples[kind],
    ['getPrice', ['bad'], {}, 429],
    ['getPrice', ['bad'], {}, 502],
  ]) {
    const c = { method, args, body, status }
    globalThis.fetch = async (url, init) => {
      c.url = url
      c.headers = init.headers
      return new Response(JSON.stringify(body), { status, headers: { 'retry-after': '19.7' } })
    }
    try {
      c.result = await provider[method](...args)
    } catch (e) {
      c.error = e.message
      c.retry = e.retryAfterSeconds ?? null
    }
    cases.push(c)
  }
  results[kind] = cases
}
console.log(JSON.stringify({ now, results }))
