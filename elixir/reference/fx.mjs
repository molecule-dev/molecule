import * as ecb from '@molecule/api-fx-rates-ecb'
import * as ox from '@molecule/api-fx-rates-openexchange'
import { bond } from '@molecule/api-bond'
const european = process.argv[2] === 'ecb'
const create = european ? ecb.createProvider : ox.createProvider
const envelope = (days) =>
  `<gesmes:Envelope xmlns:gesmes="sample"><Cube>${days.map(([day, rate]) => `<Cube time="${day}"><Cube currency="USD" rate="${rate}"/><Cube currency="JPY" rate="150.5"/><Cube currency="BAD" rate="bad"/></Cube>`).join('')}</Cube></gesmes:Envelope>`
const latest = envelope([['2026-03-20', 1.25]])
const historical = envelope([
  ['2026-03-15', 1.22],
  ['2026-03-17', 1.23],
  ['2026-03-19', 1.24],
])
const out = []
for (const shared of [false, true]) {
  const cache = new Map()
  const requests = [],
    operations = []
  if (shared)
    bond('cache', {
      get: async (k) => {
        operations.push(['get', k])
        return cache.get(k)
      },
      set: async (k, v, o) => {
        operations.push(['set', k, v, o.ttl])
        cache.set(k, structuredClone(v))
      },
    })
  let status = 200
  globalThis.fetch = async (url, o) => {
    const raw = european
      ? url.includes('hist')
        ? historical
        : latest
      : JSON.stringify(
          url.includes('currencies')
            ? { EUR: 'Euro', GBP: 'Pound', USD: 'Dollar' }
            : {
                timestamp:
                  Date.parse(url.includes('historical') ? '2026-03-17' : '2026-03-20') / 1000,
                base: 'USD',
                rates: { EUR: 0.8, JPY: 150.5 },
              },
        )
    requests.push({ url, accept: o.headers.Accept, raw, status })
    return new Response(raw, { status })
  }
  const make = () => create({ baseUrl: 'https://example.test/fixture', appId: 'fixture' })
  let p = make()
  const rows = []
  for (const [op, args, reset = false, code = 200] of [
    ['getDailyRates', [null]],
    ['getRate', ['EUR', 'USD', null]],
    ['getRate', ['USD', 'EUR', null]],
    ['getRate', ['X', 'X', null]],
    ['getRate', ['X', 'USD', null]],
    ['getRate', ['EUR', 'X', null]],
    ['convert', [-2, 'EUR', 'USD', null]],
    ['convert', [75, 'EUR', 'JPY', null]],
    ['listSupportedCurrencies', []],
    ['listSupportedCurrencies', []],
    ...['2026-03-20', '2026-03-18', '2026-03-17', '2026-01-01'].map((day) => [
      'getDailyRates',
      [{ asOf: day }],
    ]),
    ['getDailyRates', [null], true],
    ...(shared ? [] : [['getDailyRates', [null], true, 503]]),
  ]) {
    status = code
    if (reset) p = make()
    const row = { op, args, reset }
    try {
      row.value = await p[op](
        ...args.map((v) => (v?.asOf ? { asOf: new Date(v.asOf) } : (v ?? undefined))),
      )
    } catch (e) {
      row.error = e.message
    }
    row.requests = requests.splice(0)
    row.cache = operations.splice(0)
    rows.push(row)
  }
  out.push({ shared, rows })
}
console.log(JSON.stringify(out))
