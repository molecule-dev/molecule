import { bond, unbond } from '@molecule/api-bond'
import * as ecb from '@molecule/api-fx-rates-ecb'
import * as open from '@molecule/api-fx-rates-openexchange'
const cube = (date, usd) =>
  `<Cube time="${date}"><Cube currency="USD" rate="${usd}"/><Cube currency="JPY" rate="150.5"/><Cube currency="BAD" rate="oops"/></Cube>`
const xml = `<gesmes:Envelope xmlns:gesmes="urn:gesmes"><Cube>${cube('2026-03-06', 1.25)}${cube('2026-03-09', 2)}</Cube></gesmes:Envelope>`
const json = {
  timestamp: Date.parse('2026-03-09T00:00:00Z') / 1000,
  base: 'USD',
  rates: { EUR: 0.5, JPY: 75.25, USD: 5 },
}
const codes = { USD: 'USD', JPY: 'Yen', EUR: 'Euro' }
const ops = [
  ['getDailyRates'],
  ['getRate', 'USD', 'EUR'],
  ['getRate', 'EUR', 'JPY'],
  ['getRate', 'JPY', 'USD'],
  ['getRate', 'ZZZ', 'ZZZ'],
  ['getRate', 'XXX', 'EUR'],
  ['getRate', 'USD', 'XXX'],
  ['convert', 1, 'USD', 'EUR'],
  ['convert', -1, 'USD', 'EUR'],
  ['convert', 123456, 'JPY', 'USD'],
  ['listSupportedCurrencies'],
  ['listSupportedCurrencies'],
  ...['2026-03-09', '2026-03-08', '2026-03-06', '2025-01-01'].map((day) => [
    'getDailyRates',
    { asOf: new Date(day) },
  ]),
]
async function run(module, kind, mode) {
  const events = []
  const cache = new Map()
  const options = {
    appId: 'sample +/id',
    timeout: 1450,
    cacheTtlMs: mode === 'disabled' ? 0 : 5500,
  }
  if (mode === 'missing') options.appId = ''
  if (mode === 'cache' || mode === 'broken')
    bond('cache', {
      get(key) {
        events.push(['get', key])
        if (mode === 'broken') throw Error('cache')
        return cache.get(key)
      },
      set(key, value, { ttl }) {
        events.push(['set', key, value, ttl])
        if (mode === 'broken') throw Error('cache')
        cache.set(key, JSON.parse(JSON.stringify(value)))
      },
    })
  globalThis.fetch = async (url, { headers }) => {
    events.push(['get-url', url, headers])
    const body =
      kind === 'ecb' ? xml : JSON.stringify(url.includes('currencies.json') ? codes : json)
    return new Response(body, { status: mode === 'error' ? 403 : 200 })
  }
  const results = []
  for (let i = 0; i < (mode === 'cache' ? 2 : 1); i++) {
    const provider = module.createProvider(options)
    for (const [method, ...args] of ops) {
      try {
        results.push({ value: await provider[method](...args) })
      } catch (e) {
        results.push({ error: e.message })
      }
    }
  }
  unbond('cache')
  return { mode, events, results }
}
const samples = { ecb: [], open: [] }
for (const mode of ['local', 'disabled', 'cache', 'broken', 'error', 'missing']) {
  samples.ecb.push(await run(ecb, 'ecb', mode))
  samples.open.push(await run(open, 'open', mode))
}
console.log(JSON.stringify({ ops, xml, json, codes, samples }))
