import { createProvider as ecb } from '@molecule/api-fx-rates-ecb'
import { createProvider as openexchange } from '@molecule/api-fx-rates-openexchange'
const cube = (date, rate) =>
  `<Cube time="${date}"><Cube currency="USD" rate="${rate}"/><Cube currency="GBP" rate="0.5"/></Cube>`
const xml = (data) => `<g:Envelope xmlns:g="urn:fx"><Cube>${data}</Cube></g:Envelope>`
const feeds = {
  '/eurofxref-daily.xml': xml(cube('2026-03-10', 1.25)),
  '/eurofxref-hist-90d.xml': xml(cube('2026-03-06', 1.1) + cube('2026-03-09', 1.5)),
  '/latest.json?base=USD': JSON.stringify({
    base: 'USD',
    timestamp: 1773100800,
    rates: { EUR: 0.8, GBP: 0.5 },
  }),
  '/historical/2026-03-08.json?base=USD': JSON.stringify({
    base: 'USD',
    timestamp: 1772928000,
    rates: { EUR: 0.7, GBP: 0.6 },
  }),
  '/currencies.json': JSON.stringify({ USD: 'Dollar', GBP: 'Pound', EUR: 'Euro' }),
}
const scenarios = []
for (const [kind, factory] of Object.entries({ ecb, openexchange })) {
  const requests = [],
    cases = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(input)
    if (kind === 'openexchange' && url.searchParams.get('app_id') !== 'fixture')
      throw Error('Missing test id')
    url.searchParams.delete('app_id')
    const path = url.pathname + url.search
    requests.push([path, init.headers.Accept])
    return new Response(feeds[path] ?? '', { status: path in feeds ? 200 : 404 })
  }
  const provider = factory({ baseUrl: 'https://example.test', appId: 'fixture' })
  for (const [method, ...args] of [
    ['getDailyRates'],
    ['getRate', 'USD', 'GBP'],
    ['getRate', 'EUR', 'EUR'],
    ['convert', 101, 'EUR', 'GBP'],
    ['convert', -101, 'EUR', 'GBP'],
    ['listSupportedCurrencies'],
    ['listSupportedCurrencies'],
    ['getRate', 'XXX', 'USD'],
    ['getRate', 'USD', 'XXX'],
    ['getDailyRates', { asOf: new Date('2026-03-08') }],
    ['getDailyRates', { asOf: new Date('2010-01-01') }],
  ]) {
    try {
      cases.push({ method, args, result: await provider[method](...args) })
    } catch (e) {
      cases.push({ method, args, error: e.message })
    }
  }
  scenarios.push({ kind, cases, requests })
}
console.log(JSON.stringify({ scenarios, feeds }))
