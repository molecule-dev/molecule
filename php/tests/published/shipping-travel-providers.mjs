import { provider as easypost } from '@molecule/api-shipping-easypost'
import { provider as shippo } from '@molecule/api-shipping-shippo'
import { createProvider as createAmadeusFlights } from '@molecule/api-flights-amadeus'
import { createProvider as createAmadeusHotels } from '@molecule/api-hotels-amadeus'
import { createProvider as createAmadeusTravel } from '@molecule/api-travel-amadeus'

const kind = process.argv[2]

function mockFetch(routes) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const headers = {}
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
    } else if (init.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = String(v)
      }
    }
    const body = typeof init.body === 'string' ? init.body : null
    calls.push({ method, url: String(url), headers, body })
    const next = routes.shift()
    if (!next) throw new Error(`Unexpected fetch: ${method} ${url}`)
    const status = next.status ?? 200
    const respHeaders = new Headers(next.headers ?? { 'content-type': 'application/json' })
    const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? {})
    return new Response(text, { status, headers: respHeaders })
  }
  return calls
}

const normalize = (v) => JSON.parse(JSON.stringify(v))

if (kind === 'shipping-easypost') {
  process.env.EASYPOST_API_KEY = 'EZTKtestsecret123'
  process.env.EASYPOST_API_URL = 'https://easypost.test/v2'
  const calls = mockFetch([
    {
      body: {
        id: 'shp_101',
        rates: [
          {
            id: 'rate_1',
            carrier: 'USPS',
            service: 'Priority',
            rate: '9.45',
            currency: 'USD',
            delivery_days: 2,
            delivery_date: '2026-12-20T18:00:00Z',
          },
        ],
      },
    },
    {
      body: {
        id: 'shp_101',
        tracking_code: '9400111899223',
        postage_label: { label_url: 'https://labels.test/shp_101.png' },
        selected_rate: {
          id: 'rate_1',
          carrier: 'USPS',
          service: 'Priority',
          rate: '9.45',
          currency: 'USD',
        },
      },
    },
    { body: {} },
    {
      body: {
        carrier: 'USPS',
        tracking_code: '9400111899223',
        status: 'in_transit',
        est_delivery_date: '2026-12-20T18:00:00Z',
        tracking_details: [
          {
            datetime: '2026-12-18T12:00:00Z',
            status: 'in_transit',
            message: 'Departed facility',
            tracking_location: { city: 'Denver', state: 'CO', country: 'US' },
          },
        ],
      },
    },
    { status: 401, body: 'Invalid key EZTKtestsecret123' },
  ])
  const carriers = await easypost.listSupportedCarriers()
  const quote = await easypost.createShipment({
    from: {
      name: 'Alice',
      street1: '1 Main',
      city: 'SF',
      state: 'CA',
      postalCode: '94105',
      country: 'US',
    },
    to: {
      name: 'Bob',
      street1: '2 Oak',
      city: 'NYC',
      state: 'NY',
      postalCode: '10001',
      country: 'US',
    },
    parcels: [
      { length: 25.4, width: 12.7, height: 10.16, distanceUnit: 'cm', weight: 1, massUnit: 'kg' },
    ],
  })
  const label = await easypost.createLabel(quote.shipmentId, quote.rates[0])
  await easypost.voidLabel(label.id)
  const tracking = await easypost.trackPackage('usps', '9400111899223')
  let multiError = ''
  try {
    await easypost.createShipment({
      from: { street1: '1', city: 'SF', postalCode: '94105', country: 'US' },
      to: { street1: '2', city: 'NY', postalCode: '10001', country: 'US' },
      parcels: [
        { length: 1, width: 1, height: 1, weight: 1 },
        { length: 2, width: 2, height: 2, weight: 2 },
      ],
    })
  } catch (e) {
    multiError = e.message
  }
  let apiError = ''
  try {
    await easypost.voidLabel('shp_bad')
  } catch (e) {
    apiError = e.message
  }
  console.log(
    JSON.stringify(normalize({ carriers, quote, label, tracking, multiError, apiError, calls })),
  )
} else if (kind === 'shipping-shippo') {
  process.env.SHIPPO_API_KEY = 'shippo_test_aaaaaa'
  process.env.SHIPPO_API_URL = 'https://shippo.test'
  const calls = mockFetch([
    {
      body: {
        object_id: 'shp_sp_1',
        rates: [
          {
            object_id: 'rt_sp_1',
            provider: 'UPS',
            servicelevel: { name: 'Ground', token: 'ups_ground' },
            amount: '12.50',
            currency: 'USD',
            estimated_days: 3,
          },
        ],
      },
    },
    {
      body: {
        object_id: 'tx_1',
        status: 'SUCCESS',
        tracking_number: '1Z999',
        label_url: 'https://shippo.test/tx_1.pdf',
      },
    },
    { body: { object_id: 'ref_1' } },
    {
      body: {
        carrier: 'UPS',
        tracking_number: '1Z999',
        tracking_status: { status: 'TRANSIT' },
        eta: '2026-12-21T15:00:00Z',
        tracking_history: [
          {
            status: 'DELIVERED',
            status_details: 'Left at front door',
            status_date: '2026-12-21T14:30:00Z',
            location: { city: 'Austin', state: 'TX', country: 'US' },
          },
        ],
      },
    },
    { status: 403, body: 'Rejected shippo_test_aaaaaa' },
  ])
  const carriers = await shippo.listSupportedCarriers()
  const quote = await shippo.createShipment({
    from: { street1: '1 Main', city: 'SF', postalCode: '94105', country: 'US' },
    to: { street1: '2 Oak', city: 'NYC', postalCode: '10001', country: 'US' },
    parcels: [
      { length: 10, width: 5, height: 4, weight: 2 },
      { length: 8, width: 4, height: 3, distanceUnit: 'cm', weight: 500, massUnit: 'g' },
    ],
  })
  const label = await shippo.createLabel(quote.shipmentId, quote.rates[0])
  await shippo.voidLabel(label.id)
  const tracking = await shippo.trackPackage('UPS', '1Z999')
  let apiError = ''
  try {
    await shippo.voidLabel('tx_bad')
  } catch (e) {
    apiError = e.message
  }
  console.log(JSON.stringify(normalize({ carriers, quote, label, tracking, apiError, calls })))
} else if (kind === 'flights-amadeus') {
  const calls = mockFetch([
    { body: { access_token: 'tok_fl_1', expires_in: 1799, token_type: 'Bearer' } },
    {
      body: {
        data: [
          {
            type: 'flight-offer',
            id: 'off_1',
            itineraries: [
              {
                duration: 'PT5H30M',
                segments: [
                  {
                    departure: { iataCode: 'SFO', at: '2026-12-25T08:00:00', terminal: '2' },
                    arrival: { iataCode: 'JFK', at: '2026-12-25T16:30:00' },
                    carrierCode: 'UA',
                    number: '100',
                    aircraft: { code: '789' },
                    duration: 'PT5H30M',
                  },
                ],
              },
            ],
            price: { total: '310.00', grandTotal: '325.50', currency: 'USD' },
          },
        ],
      },
    },
    {
      body: {
        data: {
          type: 'flight-offers-pricing',
          flightOffers: [
            {
              type: 'flight-offer',
              id: 'off_1',
              itineraries: [
                {
                  duration: 'PT5H30M',
                  segments: [
                    {
                      departure: { iataCode: 'SFO', at: '2026-12-25T08:00:00', terminal: '2' },
                      arrival: { iataCode: 'JFK', at: '2026-12-25T16:30:00' },
                      carrierCode: 'UA',
                      number: '100',
                      aircraft: { code: '789' },
                      duration: 'PT5H30M',
                    },
                  ],
                },
              ],
              price: { total: '310.00', grandTotal: '325.50', currency: 'USD' },
              travelerPricings: [
                {
                  travelerId: '1',
                  travelerType: 'ADULT',
                  price: { total: '325.50', currency: 'USD' },
                  fareDetailsBySegment: [{ segmentId: '1', cabin: 'BUSINESS' }],
                },
              ],
            },
          ],
        },
      },
    },
    {
      body: {
        data: {
          type: 'flight-offers-pricing',
          flightOffers: [
            {
              type: 'flight-offer',
              id: 'off_1',
              itineraries: [],
              price: { total: '310.00', grandTotal: '330.00', currency: 'USD' },
              travelerPricings: [
                {
                  travelerId: '1',
                  travelerType: 'CHILD',
                  price: { total: '330.00', currency: 'USD' },
                  fareDetailsBySegment: [{ segmentId: '1', cabin: 'ECONOMY' }],
                },
              ],
            },
          ],
        },
      },
    },
    { status: 429, headers: { 'retry-after': '45' }, body: {} },
  ])
  const p = createAmadeusFlights({
    clientId: 'cid',
    clientSecret: 'csec',
    baseUrl: 'https://amadeus.test',
  })
  const offers = await p.searchFlights({
    origin: 'SFO',
    destination: 'JFK',
    departureDate: '2026-12-25',
    adults: 2,
    children: 1,
    cabin: 'business',
    maxResults: 5,
  })
  const detail = await p.getOffer('off_1')
  const priced = await p.priceOffer('off_1')
  delete priced.pricedAt
  let unknownCode = ''
  try {
    await p.getOffer('missing')
  } catch (e) {
    unknownCode = e.code
  }
  let rateErr = null
  try {
    await p.searchFlights({ origin: 'SFO', destination: 'LAX', departureDate: '2026-12-26' })
  } catch (e) {
    rateErr = { code: e.code, retryAfterSeconds: e.retryAfterSeconds }
  }
  console.log(JSON.stringify(normalize({ offers, detail, priced, unknownCode, rateErr, calls })))
} else if (kind === 'hotels-amadeus') {
  const calls = mockFetch([
    { body: { access_token: 'tok_ht_1', expires_in: 1799, token_type: 'Bearer' } },
    {
      body: {
        data: [
          {
            hotelId: 'HTPAR001',
            name: 'Grand Hotel Paris',
            iataCode: 'PAR',
            rating: '5',
            geoCode: { latitude: 48.8566, longitude: 2.3522 },
            address: {
              countryCode: 'FR',
              cityName: 'Paris',
              lines: ['1 Rue de Rivoli'],
              postalCode: '75001',
            },
            distance: { value: 1.2, unit: 'KM' },
          },
        ],
      },
    },
    {
      body: {
        data: [
          {
            hotel: { hotelId: 'HTPAR001', name: 'Grand Hotel Paris' },
            offers: [
              {
                id: 'ho_2',
                checkInDate: '2026-12-25',
                checkOutDate: '2026-12-27',
                price: { total: '420.00', currency: 'EUR' },
              },
              {
                id: 'ho_1',
                checkInDate: '2026-12-25',
                checkOutDate: '2026-12-27',
                price: { total: '350.00', currency: 'EUR' },
                policies: { cancellations: [{ numberOfNights: 0 }] },
              },
            ],
          },
        ],
      },
    },
    {
      body: {
        data: [
          {
            hotel: { hotelId: 'HTPAR001', name: 'Grand Hotel Paris' },
            offers: [
              {
                id: 'ho_1',
                checkInDate: '2026-12-25',
                checkOutDate: '2026-12-27',
                rateCode: 'RAC',
                guests: { adults: 2 },
                room: { description: { text: 'Deluxe King' } },
                price: { total: '350.00', currency: 'EUR' },
                policies: { cancellations: [{ numberOfNights: 1 }] },
              },
            ],
          },
        ],
      },
    },
  ])
  const p = createAmadeusHotels({
    clientId: 'cid',
    clientSecret: 'csec',
    baseUrl: 'https://amadeus.test',
  })
  const hotels = await p.searchHotels({
    cityCode: 'PAR',
    checkInDate: '2026-12-25',
    checkOutDate: '2026-12-27',
    adults: 2,
    rooms: 1,
    ratings: [4, 5],
  })
  const offers = await p.getHotelOffers('HTPAR001', {
    checkInDate: '2026-12-25',
    checkOutDate: '2026-12-27',
    adults: 2,
  })
  let bookErr = ''
  try {
    await p.bookHotel('ho_1', { firstName: 'A', lastName: 'B', email: 'a@b.c' })
  } catch (e) {
    bookErr = e.cause?.code ?? ''
  }
  console.log(JSON.stringify(normalize({ hotels, offers, bookErr, calls })))
} else if (kind === 'travel-amadeus') {
  const calls = mockFetch([
    { body: { access_token: 'tok_tr_1', expires_in: 1799, token_type: 'Bearer' } },
    {
      body: {
        data: [
          {
            id: 'tf_1',
            itineraries: [
              {
                duration: 'PT2H15M',
                segments: [
                  {
                    departure: { iataCode: 'LHR', at: '2026-12-25T09:00:00', terminal: '5' },
                    arrival: { iataCode: 'CDG', at: '2026-12-25T11:15:00' },
                    carrierCode: 'BA',
                    number: '304',
                    duration: 'PT2H15M',
                  },
                ],
              },
            ],
            price: { total: '180.00', currency: 'EUR' },
          },
        ],
      },
    },
    { body: { data: [{ hotelId: 'HTCDG01', name: 'Hotel Louvre', rating: '4' }] } },
    { body: { data: [{ iataCode: 'CDG', geoCode: { latitude: 48.8566, longitude: 2.3522 } }] } },
    {
      body: {
        data: [
          {
            hotel: { hotelId: 'HTCDG01', name: 'Hotel Louvre', rating: '4' },
            offers: [
              {
                id: 'tho_1',
                checkInDate: '2026-12-25',
                checkOutDate: '2026-12-28',
                room: { description: { text: 'Standard Double' } },
                price: { total: '299.00', currency: 'EUR' },
                policies: { cancellations: [] },
              },
            ],
          },
        ],
      },
    },
    {
      body: {
        data: [
          {
            id: 'act_1',
            name: 'Louvre Guided Tour',
            shortDescription: 'Skip the line tour',
            geoCode: { latitude: 48.8606, longitude: 2.3376 },
            pictures: ['https://img.test/louvre.jpg'],
            bookingLink: 'https://book.test/louvre',
            minimumDuration: 'PT2H',
            price: { amount: '55.00', currencyCode: 'EUR' },
          },
        ],
      },
    },
  ])
  const p = createAmadeusTravel({
    clientId: 'cid',
    clientSecret: 'csec',
    baseUrl: 'https://amadeus.test',
  })
  const trip = await p.searchTripOptions({
    origin: 'LHR',
    destination: 'CDG',
    departureDate: '2026-12-25',
    returnDate: '2026-12-28',
    travelers: { adults: 2 },
    includeFlights: true,
    includeHotels: true,
    includeActivities: true,
    maxResultsPerCategory: 5,
  })
  const cars = await p.searchCars({
    pickupLocation: 'CDG',
    pickupDate: '2026-12-25',
    dropoffDate: '2026-12-28',
  })
  console.log(
    JSON.stringify(
      normalize({ trip, cars, callUrls: calls.map((c) => `${c.method} ${c.url}`).sort() }),
    ),
  )
}
