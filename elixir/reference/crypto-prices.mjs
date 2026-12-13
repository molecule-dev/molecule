import * as cmc from '@molecule/api-crypto-prices-coinmarketcap'
import * as gecko from '@molecule/api-crypto-prices-coingecko'
const isCmc = process.argv[2] === 'coinmarketcap'
const pkg = isCmc ? cmc : gecko
Date.now = () => 1780000000123
const last_updated = '2026-03-19T10:20:30Z'
const quote = { price: 55, percent_change_24h: -3, market_cap: 88, volume_24h: 99, last_updated }
const coin = {
  id: 123,
  name: 'Coin',
  symbol: 'COIN',
  last_updated,
  quote: { USD: quote, eur: quote },
  cmc_rank: 4,
  total_supply: 34,
  circulating_supply: 22,
}
const listing = {
  id: 'coin',
  name: 'Coin',
  symbol: 'coin',
  last_updated,
  current_price: 20,
  market_cap_rank: 3,
  price_change_percentage_24h: -4,
}
const lists = isCmc ? { data: [coin] } : [listing]
const price = isCmc
  ? { data: { COIN: [coin], 123: coin } }
  : {
      coin: { usd: 20, usd_24h_change: 2, eur: 10, last_updated_at: 1780000000 },
      123: { usd: 6, last_updated_at: 1780000000 },
    }
const stats = isCmc
  ? price
  : {
      last_updated,
      market_data: {
        current_price: { usd: 25, eur: 34 },
        market_cap: { usd: 30 },
        total_volume: { usd: 4 },
        circulating_supply: 123,
        total_supply: 456,
        price_change_percentage_24h: -3,
      },
    }
const history = isCmc
  ? {
      data: {
        COIN: [
          {
            quotes: [
              { timestamp: last_updated, quote: { USD: quote } },
              { timestamp: last_updated, quote: {} },
            ],
          },
        ],
      },
    }
  : {
      prices: [
        [1780000000123, 1],
        [1780000002123, 2],
      ],
    }
const cases = [
  ['listCoins', [null], lists],
  ['listCoins', [{ limit: 5, page: 3, vsCurrency: 'eur', order: 'market-cap-asc' }], lists],
  ['listSupportedSymbols', [], lists],
  ...[
    ['coin', null],
    ['coin', 'eur'],
    ['123', 'usd'],
    ['unknown', null],
    ['coin', 'bad'],
  ].map((args) => ['getPrice', args, price]),
  ...[
    ['coin', null],
    ['coin', 'eur'],
    ['coin', 'bad'],
  ].map((args) => ['getMarketStats', args, stats]),
  ['getMarketStats', ['bad', 'usd'], { data: {} }],
  ['getHistorical', ['coin', 7, null], history],
  ['getHistorical', ['a b/c', 30, 'eur'], history],
  ...[401, 403, 429, 500].map((status) => ['listCoins', [null], {}, status]),
  ['listCoins', [null], lists, 200, ''],
]
const rows = []
for (const [op, args, body, status = 200, apiKey = 'fixture'] of cases) {
  const row = { op, args, body, status, apiKey }
  globalThis.fetch = async (url, o) => {
    const headers = new Headers(o.headers)
    row.request = [
      url,
      headers.get('accept'),
      headers.get(isCmc ? 'X-CMC_PRO_API_KEY' : 'x-cg-pro-api-key'),
    ]
    return new Response(JSON.stringify(body), { status, headers: { 'retry-after': '3.8' } })
  }
  try {
    row.value = await pkg.createProvider({ apiKey })[op](...args.map((x) => x ?? undefined))
  } catch (e) {
    row.error = [e.message, e.status, e.code, e.retryAfterSeconds]
  }
  rows.push(row)
}
console.log(JSON.stringify(rows))
