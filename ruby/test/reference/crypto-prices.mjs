import * as gecko from '@molecule/api-crypto-prices-coingecko'
import * as cap from '@molecule/api-crypto-prices-coinmarketcap'
const now = '2026-03-05T05:30:01.123Z'
Date.now = () => Date.parse(now)
const updated = '2026-03-01T04:05:06.789+04:00'
const id = 'abc +/id'
const listed = { id: 1, name: 'Coin', symbol: 'ABC', last_updated: updated }
const options = { vsCurrency: 'eur', order: 'market-cap-asc', limit: 3, page: 4 }
const price = { price: 0, volume_24h: 2, percent_change_24h: -3, market_cap: 11, last_updated: now }
const row = {
  ...listed,
  quote: { USD: price, eur: { price: 1 } },
  cmc_rank: 5,
  circulating_supply: 0,
  total_supply: '5',
}
const stats = {
  current_price: { usd: 2 },
  market_cap: { usd: 0 },
  total_volume: { usd: 1 },
  price_change_percentage_24h: -0.1,
  circulating_supply: 'n/a',
  total_supply: 300,
}
const coin = {
  ...listed,
  id,
  current_price: 23,
  price_change_percentage_24h: null,
  market_cap_rank: 3,
}
const quote = { data: { ABC: [row, listed], 1: row } }
const common = [
  ['getPrice', ['missing'], { data: {} }],
  ['getPrice', ['test'], {}, 403],
  ...['5.6', 'bad', 'Wed, 21 Oct 2015 07:28:00 GMT', null].map((delay) => [
    'getPrice',
    ['rate'],
    {},
    429,
    delay,
  ]),
  ['getPrice', ['timeout'], {}, 503],
]
const fixtures = {
  gecko: [
    ['listCoins', [], [coin]],
    ['listCoins', [options], [coin]],
    ['getPrice', [id], { [id]: { usd: 0, usd_24h_change: 1, last_updated_at: 100000 } }],
    [
      'getPrice',
      [id, 'eur'],
      { [id]: { eur: 100, eur_24h_change: 'n/a', last_updated_at: 200000 } },
    ],
    ['getPrice', [id], { [id]: { usd: 'missing' } }],
    [
      'getHistorical',
      [id, 7, 'eur'],
      {
        prices: [
          [1234567890123, 1],
          [0, 2.1],
        ],
      },
    ],
    ['listSupportedSymbols', [], [coin, { id: 'token' }]],
    ['getMarketStats', [id], { last_updated: updated, market_data: stats }],
    ['getMarketStats', [id, 'eur'], { market_data: stats }],
    ['getMarketStats', [id], { market_data: { current_price: { usd: 4 }, last_updated: now } }],
    ...common,
  ],
  cap: [
    ['listCoins', [], { data: [row, listed] }],
    ['listCoins', [options], { data: [row] }],
    ['getPrice', ['abc'], quote],
    ['getPrice', ['1', 'eur'], quote],
    ['getPrice', ['1', 'jpy'], quote],
    ['getMarketStats', ['1'], quote],
    ['getMarketStats', ['abc', 'eur'], quote],
    ['getMarketStats', ['abc', 'cad'], quote],
    ['getMarketStats', ['absent'], quote],
    [
      'getHistorical',
      ['abc', 7],
      {
        data: {
          ABC: [
            {
              quotes: [
                { timestamp: updated, quote: row.quote },
                { timestamp: now, quote: {} },
              ],
            },
          ],
        },
      },
    ],
    ['getHistorical', ['1', 0, 'eur'], { data: {} }],
    ['listSupportedSymbols', [], { data: [row, listed] }],
    ...common,
  ],
}
const result = {}
for (const [kind, module] of Object.entries({ gecko, cap })) {
  result[kind] = []
  for (const apiKey of [null, 'sample']) {
    const provider = module.createProvider({ apiKey, timeout: 1450 })
    for (const [method, args, data, status = 200, delay] of fixtures[kind]) {
      const calls = []
      globalThis.fetch = async (url, { headers }) => {
        calls.push([url, headers])
        return new Response(JSON.stringify(data), {
          status,
          headers: delay ? { 'retry-after': delay } : {},
        })
      }
      const sample = { apiKey, method, args, data, status, delay, calls }
      try {
        sample.value = await provider[method](...args)
      } catch (e) {
        sample.error = { message: e.message, status: e.status, retry: e.retryAfterSeconds }
      }
      result[kind].push(sample)
    }
  }
}
console.log(JSON.stringify({ now, result }))
