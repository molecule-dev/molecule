import { createProvider } from '@molecule/api-hotels-amadeus'
const rows = []
for (let i = 0; i < 80; i++) {
  const config = {
    clientId: i === 0 ? '' : 'client &',
    clientSecret: 'fixture/#',
    useProduction: i % 2 === 0,
    baseUrl: i % 8 === 7 ? 'https://example.test/fixture' : undefined,
  }
  const api = createProvider(config)
  const common = {
    checkInDate: i % 13 === 1 ? '2026' : '2026-03-08',
    checkOutDate: '2026-03-09',
    adults: i % 2 ? 2 : undefined,
  }
  const input = {
    ...common,
    cityCode: i % 10 === 3 ? undefined : 'FRA',
    location: i % 2 ? undefined : { lat: 52.54, lon: 13.12, radius: i % 4 ? 15 : undefined },
    ratings: i % 3 ? [3, 4, 5] : undefined,
    rooms: i % 3 ? 2 : undefined,
  }
  const calls = []
  globalThis.fetch = async (url, options) => {
    const token = url.endsWith('/token'),
      search = url.includes('locations')
    const status = token && i % 17 === 2 ? 403 : !token && i % 17 === 3 ? 422 : 200
    let response
    if (status !== 200 || i % 17 === 4 || (!token && i % 17 === 5))
      response = { errors: [{ detail: 'Booking error details' }] }
    else if (token)
      response = {
        access_token: i % 17 === 6 ? '' : 'fixture',
        expires_in: i % 3 === 0 ? 10 : 3600,
      }
    else if (search)
      response = {
        data: [
          {},
          ...Array.from({ length: i % 5 ? 3 : 41 }, (_, j) => ({
            hotelId: 'hotel #' + j,
            name: j % 2 ? 'Inn' : undefined,
            iataCode: 'FRA',
            rating: j % 3 ? 'None' : '4.5',
            address: { cityName: 'Frankfurt', countryCode: 'DE', lines: ['1', '', null, 'Road'] },
            geoCode: { latitude: 51.55, longitude: 10.01 },
            distance: { value: 0.1 },
          })),
        ],
      }
    else
      response = {
        data: new URL(url).searchParams
          .get('hotelIds')
          .split(',')
          .map((hotelId) => ({
            hotel: { hotelId },
            offers: [
              {},
              ...['54.23', '32.17', 'bad'].map((total, j) => ({
                id: 'o' + j,
                ...common,
                price: { total, currency: 'EUR' },
                room: { description: { text: 'room' } },
                guests: { adults: 2 },
                policies: { cancellations: i % 2 ? [{ numberOfNights: j }] : [] },
                rateCode: 'rate',
              })),
            ],
          })),
      }
    calls.push({
      url,
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      response,
      status,
      replyHeaders: {},
    })
    return Response.json(response, { status })
  }
  const tests = []
  for (const [action, arg] of [
    ['searchHotels', input],
    ['getHotelOffers', common],
    ['bookHotel', {}],
  ]) {
    try {
      tests.push({
        action,
        arg,
        value: await (action === 'searchHotels'
          ? api.searchHotels(arg)
          : api[action]('hotel #1', arg)),
      })
    } catch (e) {
      tests.push({ action, arg, error: e.message, name: e.name, code: e.cause?.code })
    }
  }
  rows.push({ config, tests, calls })
}
process.stdout.write(JSON.stringify({ rows }))
