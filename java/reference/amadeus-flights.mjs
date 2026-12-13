import { createProvider } from '@molecule/api-flights-amadeus'
const now = Date.parse('2026-03-04T06:07:08.000Z')
globalThis.Date = class extends Date {
  constructor(...args) {
    super(...(args.length ? args : [now]))
  }
  static now() {
    return now
  }
}
const rows = []
for (let i = 0; i < 96; i++) {
  const config = {
    clientId: i === 0 ? '' : 'client &',
    clientSecret: 'fixture/#',
    offerCacheSize: i % 4 === 0 ? 1 : 3,
    useProduction: i % 2 === 0,
    baseUrl: i % 8 === 7 ? 'https://example.test/fixture' : undefined,
  }
  const api = createProvider(config)
  const input = {
    origin: 'JFK',
    destination: 'CDG',
    departureDate: '2027-03-18',
    returnDate: i % 2 ? '2027-04-04' : undefined,
    cabin: ['first', 'business', 'premium-economy', 'economy', undefined][i % 5],
    adults: i % 2 ? 2 : undefined,
    children: i % 3,
    infants: i % 2,
    maxResults: i % 7,
  }
  const calls = []
  const segments = [
    {
      departure: { iataCode: 'JFK', at: '2027-03-18T02:11:12', terminal: 'D' },
      arrival: { iataCode: 'CDG', at: '2027-03-18T16:11:12' },
      number: '32',
      carrierCode: 'AF',
      aircraft: i % 3 ? { code: '737' } : undefined,
      duration: i % 4 ? 'PT8H' : undefined,
    },
  ]
  const offer = {
    id: '1',
    itineraries: [
      { segments, duration: ['PT7H', 'PT50M', 'PT6H10M', 'bad'][i % 4] },
      { segments, duration: i % 2 ? 'PT50M' : undefined },
    ],
    price: { total: '50.11', grandTotal: i % 3 ? '107.23' : undefined, currency: 'EUR' },
    travelerPricings:
      i % 5
        ? ['ADULT', 'CHILD', 'HELD_INFANT', 'SEATED_INFANT', 'OTHER'].map((travelerType, j) => ({
            travelerId: String(j),
            travelerType,
            price: { total: '4.55' },
            fareDetailsBySegment: [{ cabin: 'FIRST' }, { cabin: j % 2 ? 'ECONOMY' : 'FIRST' }],
          }))
        : undefined,
  }
  globalThis.fetch = async (url, options) => {
    const token = url.endsWith('/token'),
      pricing = url.endsWith('/pricing')
    let status = 200
    if ((token && i % 13 === 1) || (!token && i % 13 === 2)) status = 429
    if ((token && i % 13 === 3) || (pricing && i % 13 === 4)) status = 401
    const response = token
      ? { access_token: 'example', expires_in: i % 3 === 0 ? 29 : 3600 }
      : pricing
        ? {
            data: {
              flightOffers:
                i % 13 === 5
                  ? []
                  : [{ ...offer, id: 'new', price: { total: '81.75', currency: 'USD' } }],
            },
          }
        : { data: [offer, { ...offer, id: '2' }] }
    const headers = { 'retry-after': ['3.5', 'x', 'Wed, 04 Mar 2026 06:07:12 GMT'][i % 3] }
    calls.push({
      url,
      method: options.method,
      headers: options.headers,
      body: pricing ? JSON.parse(options.body) : options.body,
      response,
      status,
      replyHeaders: headers,
    })
    return Response.json(response, { status, headers })
  }
  const tests = []
  for (const [action, arg] of [
    ['getOffer', '1'],
    ['searchFlights', input],
    ['getOffer', '1'],
    ['priceOffer', '2'],
    ['priceOffer', '3'],
  ]) {
    try {
      tests.push({ action, arg, value: await api[action](arg) })
    } catch (e) {
      tests.push({
        action,
        arg,
        error: e.message,
        name: e.name,
        status: e.status,
        retry: e.retryAfterSeconds,
        offerId: e.offerId,
      })
    }
  }
  rows.push({ config, tests, calls })
}
process.stdout.write(JSON.stringify({ now, rows }))
