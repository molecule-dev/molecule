import { createProvider } from '@molecule/api-travel-amadeus'
const rows = []
for (let i = 0; i < 80; i++) {
  const config = {
    clientId: i === 0 ? '' : 'client &',
    clientSecret: 'fixture/#',
    useProduction: i % 2 === 0,
    baseUrl: i % 8 === 7 ? 'https://example.test/fixture' : undefined,
  }
  const api = createProvider(config)
  const input = {
    origin: 'FRA',
    destination: 'LON',
    departureDate: '2026-03-08',
    returnDate: i % 4 ? '2026-03-09' : undefined,
    travelers: i % 3 ? { adults: 2, children: i % 2, infants: i % 3 } : undefined,
    includeFlights: i % 5 ? undefined : false,
    includeHotels: i % 6 ? undefined : false,
    includeActivities: i % 3 !== 0,
    maxResultsPerCategory: [1, 2, 23, undefined][i % 4],
  }
  let calls = []
  const geoCode = { latitude: 51.55, longitude: 10.01 }
  globalThis.fetch = async (url, options) => {
    const token = url.endsWith('/token'),
      hotels = url.includes('hotel-offers')
    const status =
      token && i % 17 === 2
        ? 403
        : hotels && i % 5 === 1
          ? 422
          : url.includes('/activities?') && i % 11 === 7
            ? 429
            : 200
    let response
    if (status !== 200 || (token && i % 17 === 4) || (!token && i % 17 === 5))
      response = { errors: [{ detail: 'Booking error details', status: 442 }] }
    else if (token)
      response = {
        access_token: i % 17 === 6 ? '' : 'fixture',
        expires_in: i % 3 === 0 ? 10 : 3600,
      }
    else if (url.includes('flights') || url.includes('flight-offers'))
      response = {
        data: [
          {
            id: 'one',
            price: { total: '12.75', currency: 'GBP' },
            itineraries: [
              {
                duration: 'PT1H',
                segments: [
                  {
                    carrierCode: 'AA',
                    number: '43',
                    duration: 'PT1H',
                    departure: { terminal: '1', iataCode: 'FRA', at: '08:15' },
                    arrival: { terminal: '3', iataCode: 'LON', at: '09:15' },
                  },
                ],
              },
            ],
          },
        ],
      }
    else if (url.includes('by-city'))
      response = {
        data: [
          {},
          ...Array.from({ length: i % 5 ? 3 : 41 }, (_, j) => ({ hotelId: 'hotel #' + j })),
        ],
      }
    else if (url.includes('cities')) response = { data: i % 7 ? [{}, { geoCode }] : [] }
    else if (url.includes('/activities?'))
      response = {
        data: [
          {},
          ...Array.from({ length: 5 }, (_, j) => ({
            id: 'a' + j,
            name: 'Tour',
            shortDescription: 'Visit',
            geoCode,
            pictures: ['https://example.org/a'],
            bookingLink: 'https://example.org/b',
            minimumDuration: 'PT1H',
            price: { amount: '5.25', currencyCode: 'EUR' },
          })),
        ],
      }
    else if (hotels)
      response = {
        data: new URL(url).searchParams
          .get('hotelIds')
          .split(',')
          .map((hotelId) => ({
            hotel: { hotelId, name: 'City Inn', rating: '4.5' },
            offers: [
              {},
              ...['54.23', '32.17', 'bad'].map((total, j) => ({
                id: 'o' + j,
                checkInDate: input.departureDate,
                checkOutDate: input.returnDate,
                price: { total, currency: 'EUR' },
                room: { description: { text: 'room' } },
                policies: { cancellations: i % 2 ? [{ numberOfNights: j }] : [] },
              })),
            ],
          })),
      }
    else throw new Error('unexpected path')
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
    ['searchTripOptions', input],
    [
      'searchActivities',
      { destination: i % 2 ? 'LON' : { lat: 11.2, lon: 14.11 }, maxResults: i % 5 },
    ],
    ['searchCars', {}],
  ]) {
    try {
      tests.push({ action, arg, value: await api[action](arg), calls })
    } catch (e) {
      tests.push({ action, arg, error: e.message, name: e.name, status: e.status, calls })
    }
    await new Promise((resolve) => setImmediate(resolve))
    calls = []
  }
  rows.push({ config, tests })
}
process.stdout.write(JSON.stringify({ rows }))
