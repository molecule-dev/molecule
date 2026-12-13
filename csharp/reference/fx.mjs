import { createProvider as ECB } from '@molecule/api-fx-rates-ecb'
import { createProvider as OE } from '@molecule/api-fx-rates-openexchange'
import { bond, unbond } from '@molecule/api-bond'
const rows = []
for (const ecb of [true, false])
  for (const mode of ['local', 'off', 'remote', 'broken', 'http', 'missing', 'malformed']) {
    const calls = [],
      cache = [],
      cases = [],
      store = new Map()
    const active = ['remote', 'broken'].includes(mode)
    if (active)
      bond('cache', {
        async get(key) {
          cache.push(['get', key])
          if (mode === 'broken') throw Error('offline')
          return store.get(key)
        },
        async set(key, value, options) {
          cache.push(['set', key, value, options.ttl])
          if (mode === 'broken') throw Error('offline')
          store.set(key, JSON.parse(JSON.stringify(value)))
        },
      })
    const xml = (dates) =>
      '<gesmes:Envelope xmlns:gesmes="urn:gesmes"><Cube>' +
      dates
        .map(
          ([date, rate]) =>
            '<Cube time="' +
            date +
            '"><Cube currency="USD" rate="' +
            rate +
            '"/><Cube currency="GBP" rate="0.5"/><Cube currency="JPY" rate="170"/><Cube currency="X" rate="oops"/></Cube>',
        )
        .join('') +
      '</Cube></gesmes:Envelope>'
    globalThis.fetch = async (url, options) => {
      const body = ecb
        ? mode === 'malformed'
          ? '<test/>'
          : url.includes('daily')
            ? xml([['2026-03-06', 1.25]])
            : xml([
                ['2026-03-02', 1],
                ['2026-03-05', 1.4],
                ['2026-03-03', 1.1],
              ])
        : JSON.stringify(
            url.includes('currencies')
              ? { EUR: 'Euro', GBP: 'Pound', USD: 'Dollar', JPY: 'Yen' }
              : {
                  base: 'USD',
                  timestamp: url.includes('latest') ? 1772755200 : 1772496000,
                  rates: { EUR: 0.8, GBP: 0.5, JPY: 145 },
                },
          )
      const status = mode === 'http' ? 429 : 200
      calls.push({ url, accept: options.headers.Accept, body, status })
      return new Response(body, { status })
    }
    const config = {
      baseUrl: 'https://rates.example.invalid',
      appId: mode === 'missing' ? '' : 'fixture',
      cacheTtlMs: mode === 'off' ? 0 : 2500,
    }
    let p
    for (let run = 0; run < 2; run++) {
      p = (ecb ? ECB : OE)(config)
      for (const date of [null, '2026-03-06', '2026-03-04', '2026-03-02', '2024-01-01']) {
        const options = date ? { asOf: new Date(date + 'T15:00:00Z') } : undefined
        for (const [op, args] of [
          ['getDailyRates', []],
          ['getRate', ['EUR', 'USD']],
          ['getRate', ['GBP', 'GBP']],
          ['getRate', ['JPY', 'GBP']],
          ['getRate', ['X', 'USD']],
          ['getRate', ['USD', 'X']],
          ['convert', [-13, 'USD', 'GBP']],
          ['convert', [113, 'EUR', 'JPY']],
          ['listSupportedCurrencies', []],
        ]) {
          const row = { op, args, options, run }
          try {
            row.value = await p[op](...args, options)
          } catch (e) {
            row.error = e.message
          }
          cases.push(row)
        }
      }
    }
    if (active) unbond('cache')
    rows.push({ ecb, mode, config, calls, cache, cases })
  }
console.log(JSON.stringify(rows))
