import * as cmc from '@molecule/api-crypto-prices-coinmarketcap'
import * as gecko from '@molecule/api-crypto-prices-coingecko'
const cap = process.argv[2] === 'COINMARKETCAP'
const pkg = cap ? cmc : gecko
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
globalThis.fetch = async (url, { headers }) => {
  const request = { url: String(url), headers }
  const index = item.requests.push(request) - 1
  return new Response(JSON.stringify(item.bodies[index]), {
    status: item.status,
    headers: item.retry ? { 'Retry-After': item.retry } : {},
  })
}
async function run(method, args, body, status = 200, retry = null, more = [], key = 'example') {
  const p = pkg.createProvider({ apiKey: key })
  item = { method, args, bodies: [body, ...more], requests: [], key, status, retry }
  try {
    item.value = await p[method](...args)
  } catch (e) {
    item.error = e.message
    item.delay = e.retryAfterSeconds
  }
  cases.push(item)
}
const stamp = new Date(now - 2001).toISOString()
const wrap = (data) => (cap ? { data } : data)
for (let n = 0; n < 36; n++) {
  const vs = ['usd', 'eur', 'jpy'][n % 3]
  const id = ['bitcoin', '42', 'eth', 'a+b /é!'][n % 4]
  const args = n % 6 === 0 ? [id] : [id, vs]
  const price = n % 4 === 0 ? 0 : 100.125 * n,
    change = n % 3 ? null : -2.34
  const meta = {
    circulating_supply: 12,
    total_supply: n % 2 ? null : 40,
    last_updated: n % 2 ? stamp : undefined,
  }
  const quote = {
    [n % 2 ? vs.toUpperCase() : vs]: {
      price,
      percent_change_24h: change,
      market_cap: 11,
      volume_24h: 203,
      last_updated: n % 5 ? undefined : stamp,
    },
  }
  const row = {
    id: cap ? n : id,
    symbol: 'BTC',
    name: 'Bitcoin',
    cmc_rank: n,
    market_cap_rank: n,
    current_price: price,
    price_change_percentage_24h: change,
    quote,
    ...meta,
    last_updated: stamp,
  }
  const lookup = (x) => wrap({ [n % 3 ? id : id.toUpperCase()]: n % 2 ? x : [x] })
  await run(
    'listCoins',
    n
      ? [
          {
            vsCurrency: vs,
            limit: n + 2,
            page: (n % 4) + 1,
            order: n % 2 ? 'market-cap-asc' : 'market-cap-desc',
          },
        ]
      : [],
    wrap([row, { ...row, quote: {}, market_cap_rank: null, cmc_rank: null }]),
  )
  await run(
    'getPrice',
    args,
    cap
      ? lookup({ ...meta, quote })
      : {
          [id]: {
            [vs]: price,
            [vs + '_24h_change']: change,
            last_updated_at: n % 2 ? 10000 : undefined,
          },
        },
  )
  await run(
    'getMarketStats',
    args,
    cap
      ? lookup({ ...meta, quote })
      : {
          market_data: {
            ...meta,
            current_price: { [vs]: price },
            market_cap: { [vs]: 11 },
            total_volume: { [vs]: 203 },
            price_change_percentage_24h: change,
          },
        },
  )
  await run(
    'getHistorical',
    [id, n - 1, vs],
    cap
      ? lookup({
          quotes: [
            { timestamp: stamp, quote },
            { timestamp: stamp, quote: {} },
          ],
        })
      : {
          prices: [
            [now, price],
            [0, 42],
          ],
        },
  )
}
for (const key of ['', 'example']) {
  await run('listSupportedSymbols', [], wrap([{ id: cap ? 42 : 'btc' }]), 200, null, [], key)
  for (const retry of [
    '0',
    '5.65',
    new Date(now + 5300).toUTCString(),
    new Date(0).toUTCString(),
    'bad',
    null,
  ])
    await run('listCoins', [], {}, 429, retry, [], key)
  for (const status of [401, 403, 502]) await run('listCoins', [], {}, status, null, [], key)
}
if (cap)
  await run(
    'listSupportedSymbols',
    [],
    wrap(Array.from({ length: 5000 }, (_, id) => ({ id }))),
    200,
    null,
    [wrap([{ id: 9999 }])],
  )
for (const method of ['getPrice', 'getMarketStats'])
  for (const x of [{}, { btc: [] }, { btc: {} }]) await run(method, ['btc'], wrap(x))
console.log(JSON.stringify({ now, cases }))
