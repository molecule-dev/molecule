import { createProvider as gecko } from '@molecule/api-crypto-prices-coingecko'
import { createProvider as market } from '@molecule/api-crypto-prices-coinmarketcap'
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
for (const cmc of [true, false])
  for (const mode of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const config = {
      apiKey: mode % 2 ? 'demo' : '',
      baseUrl: mode === 3 ? 'https://feed.example.invalid' : undefined,
    }
    const p = (cmc ? market : gecko)(config)
    for (const [op, args] of [
      ['listCoins', []],
      ['listCoins', [{ page: 4, limit: 8, order: 'market-cap-asc', vsCurrency: 'eur' }]],
      ['getPrice', ['btc']],
      ['getPrice', ['1', 'eur']],
      ['getPrice', ['one two/+', 'usd']],
      ['getHistorical', ['btc', 7]],
      ['getHistorical', ['1', 'max', 'eur']],
      ['listSupportedSymbols', []],
      ['getMarketStats', ['btc']],
      ['getMarketStats', ['1', 'eur']],
    ]) {
      const currency = args[0]?.vsCurrency ?? args[op === 'getHistorical' ? 2 : 1] ?? 'usd'
      const id = typeof args[0] === 'string' ? args[0] : 'btc'
      const stamp = '2025-03-01T04:05:06Z'
      const price = mode === 2 ? 'bad' : 14
      const base = {
        name: 'Bitcoin',
        symbol: 'BTC',
        circulating_supply: 45,
        total_supply: 50,
        last_updated: stamp,
      }
      const quote = {
        price,
        volume_24h: 67,
        market_cap: 501,
        percent_change_24h: 1.75,
        last_updated: stamp,
      }
      const rate = {
        [mode === 3 ? currency : currency.toUpperCase()]: mode === 1 ? { price } : quote,
      }
      const record = {
        id: 1,
        quote: rate,
        ...(mode === 1 ? { symbol: 'btc', name: 'Bitcoin' } : { ...base, cmc_rank: 3 }),
      }
      const cmcRow =
        op === 'getHistorical'
          ? {
              quotes: [
                { timestamp: stamp, quote: rate },
                { timestamp: stamp, quote: {} },
              ],
            }
          : record
      const cmcBody = {
        data:
          op === 'listCoins' || op === 'listSupportedSymbols'
            ? [record]
            : mode === 4
              ? {}
              : { [id.toUpperCase()]: mode % 2 ? [cmcRow] : cmcRow },
      }
      const geckoBody =
        op === 'listCoins' || op === 'listSupportedSymbols'
          ? [
              {
                ...base,
                id,
                current_price: 14,
                market_cap_rank: 3,
                price_change_percentage_24h: 1.75,
              },
            ]
          : op === 'getHistorical'
            ? {
                prices: [
                  [now, 14],
                  [now + 2000, 18],
                ],
              }
            : op === 'getPrice'
              ? mode === 4
                ? {}
                : {
                    [id]: {
                      [currency]: price,
                      ...(mode === 1
                        ? {}
                        : { [currency + '_24h_change']: 1.75, last_updated_at: 1700000000 }),
                    },
                  }
              : {
                  market_data:
                    mode === 4
                      ? {}
                      : {
                          current_price: { [currency]: price },
                          ...(mode === 1
                            ? {}
                            : {
                                ...base,
                                total_volume: { [currency]: 12 },
                                market_cap: { [currency]: 501 },
                                price_change_percentage_24h: 1.75,
                              }),
                        },
                }
      const body = cmc ? cmcBody : geckoBody
      const status = mode < 5 ? 200 : mode === 5 ? 503 : 429
      const retry = [null, '1.7', 'bad', new Date(now + 2300).toUTCString()][mode - 6] ?? null
      const row = { cmc, config, op, args, status, body, retry }
      globalThis.fetch = async (url, options) => {
        row.url = url
        row.headers = options.headers
        return Response.json(body, { status, headers: retry ? { 'retry-after': retry } : {} })
      }
      try {
        row.value = await p[op](...args)
      } catch (e) {
        row.error = {
          message: e.message,
          name: e.name,
          code: e.code,
          status: e.status,
          retryAfterSeconds: e.retryAfterSeconds,
        }
      }
      rows.push(row)
    }
  }
console.log(JSON.stringify(rows))
