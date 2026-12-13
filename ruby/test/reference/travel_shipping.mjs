const out = { flights: [], hotels: [], travel: [], easypost: [], shippo: [] }

function normHeaders(h) {
  if (!h) return {}
  if (h instanceof Headers) {
    const obj = {}
    h.forEach((v, k) => {
      obj[k.toLowerCase()] = v
    })
    return obj
  }
  const obj = {}
  for (const [k, v] of Object.entries(h)) obj[k.toLowerCase()] = v
  return obj
}

function makeMockFetch(replies, calls) {
  let idx = 0
  return async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    const body = typeof init.body === 'string' ? init.body : null
    calls.push({ url: String(url), method, headers: normHeaders(init.headers), body })
    const reply =
      typeof replies === 'function'
        ? replies(String(url), method, body)
        : (replies[idx++] ?? { status: 200, body: {} })
    if (reply.throwError) throw new Error(reply.throwError)
    const status = reply.status ?? 200
    const raw = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
    return new Response(raw, {
      status,
      headers: reply.headers ?? { 'content-type': 'application/json' },
    })
  }
}

// 1. @molecule/api-flights-amadeus
{
  const { createProvider } = await import('@molecule/api-flights-amadeus')
  const config = {
    baseUrl: 'https://amadeus.test',
    clientId: 'cid',
    clientSecret: 'csec',
    timeout: 4000,
    offerCacheSize: 2,
  }
  const provider = createProvider(config)
  const offer1 = {
    type: 'flight-offer',
    id: 'off-1',
    itineraries: [
      {
        duration: 'PT2H30M',
        segments: [
          {
            departure: { iataCode: 'JFK', at: '2026-05-01T08:00:00', terminal: '4' },
            arrival: { iataCode: 'LAX', at: '2026-05-01T10:30:00' },
            carrierCode: 'DL',
            number: '101',
            aircraft: { code: '738' },
            duration: 'PT2H30M',
          },
        ],
      },
      {
        duration: 'PT1H15M',
        segments: [
          {
            departure: { iataCode: 'LAX', at: '2026-05-05T14:00:00' },
            arrival: { iataCode: 'JFK', at: '2026-05-05T15:15:00', terminal: '2' },
            carrierCode: 'DL',
            number: '202',
          },
        ],
      },
    ],
    price: { total: '300.00', grandTotal: '345.50', currency: 'USD' },
    travelerPricings: [
      {
        travelerId: '1',
        travelerType: 'ADULT',
        price: { total: '200.00', currency: 'USD' },
        fareDetailsBySegment: [
          { segmentId: '1', cabin: 'BUSINESS' },
          { segmentId: '2', cabin: 'BUSINESS' },
        ],
      },
      {
        travelerId: '2',
        travelerType: 'CHILD',
        price: { total: '145.50', currency: 'USD' },
        fareDetailsBySegment: [
          { segmentId: '1', cabin: 'ECONOMY' },
          { segmentId: '2', cabin: 'BUSINESS' },
        ],
      },
    ],
  }
  const offer2 = {
    ...offer1,
    id: 'off-2',
    itineraries: [{ segments: offer1.itineraries[0].segments }],
    price: { total: '199.00', currency: 'EUR' },
  }
  const offer3 = { ...offer2, id: 'off-3' }

  async function run(name, target, op, args, replies) {
    const calls = []
    globalThis.fetch = makeMockFetch(replies, calls)
    let outcome
    try {
      const res = await target[op](...args)
      if (op === 'priceOffer' && res && res.pricedAt instanceof Date) {
        outcome = { result: { ...res, pricedAt: '<DATE>' } }
      } else {
        outcome = { result: res }
      }
    } catch (e) {
      outcome = {
        error: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.status !== undefined ? { status: e.status } : {}),
        ...(e.retryAfterSeconds !== undefined ? { retryAfterSeconds: e.retryAfterSeconds } : {}),
        ...(e.offerId !== undefined ? { offerId: e.offerId } : {}),
      }
    }
    out.flights.push({ name, op, args, replies, calls, outcome })
  }

  await run(
    'search_and_token',
    provider,
    'searchFlights',
    [
      {
        origin: 'JFK',
        destination: 'LAX',
        departureDate: '2026-05-01',
        returnDate: '2026-05-05',
        adults: 2,
        children: 1,
        infants: 1,
        cabin: 'business',
        maxResults: 5,
      },
    ],
    [
      { body: { access_token: 'tok-1', expires_in: 1800, token_type: 'Bearer' } },
      { body: { data: [offer1, offer2] } },
    ],
  )
  await run(
    'get_offer_cached_token',
    provider,
    'getOffer',
    ['off-1'],
    [{ body: { data: { type: 'flight-offers-pricing', flightOffers: [offer1] } } }],
  )
  await run(
    'price_offer_cached',
    provider,
    'priceOffer',
    ['off-1'],
    [{ body: { data: { type: 'flight-offers-pricing', flightOffers: [offer1] } } }],
  )
  await run(
    'get_offer_empty_502',
    provider,
    'getOffer',
    ['off-2'],
    [{ body: { data: { type: 'flight-offers-pricing', flightOffers: [] } } }],
  )
  await run(
    'evict_oldest',
    provider,
    'searchFlights',
    [{ origin: 'SFO', destination: 'ORD', departureDate: '2026-06-01' }],
    [{ body: { data: [offer3] } }],
  )
  await run('unknown_evicted', provider, 'getOffer', ['off-1'], [])
  await run(
    'rate_limit_429',
    provider,
    'searchFlights',
    [{ origin: 'JFK', destination: 'BOS', departureDate: '2026-06-01' }],
    [{ status: 429, headers: { 'retry-after': '17' }, body: {} }],
  )
  await run(
    'upstream_500',
    provider,
    'searchFlights',
    [{ origin: 'JFK', destination: 'BOS', departureDate: '2026-06-01' }],
    [{ status: 500, body: {} }],
  )
  const noCreds = createProvider({ baseUrl: 'https://amadeus.test' })
  await run(
    'missing_creds',
    noCreds,
    'searchFlights',
    [{ origin: 'JFK', destination: 'BOS', departureDate: '2026-06-01' }],
    [],
  )
  const freshRate = createProvider({
    baseUrl: 'https://amadeus.test',
    clientId: 'cid',
    clientSecret: 'csec',
  })
  await run(
    'oauth_429',
    freshRate,
    'searchFlights',
    [{ origin: 'JFK', destination: 'BOS', departureDate: '2026-06-01' }],
    [{ status: 429, headers: { 'retry-after': '9' }, body: {} }],
  )
}

// 2. @molecule/api-hotels-amadeus
{
  const { createProvider } = await import('@molecule/api-hotels-amadeus')
  const config = {
    baseUrl: 'https://amadeus.test',
    clientId: 'cid',
    clientSecret: 'csec',
    timeout: 3000,
  }
  const provider = createProvider(config)

  async function run(name, target, op, args, replies) {
    const calls = []
    globalThis.fetch = makeMockFetch(replies, calls)
    let outcome
    try {
      outcome = { result: await target[op](...args) }
    } catch (e) {
      outcome = { error: e.message, ...(e.cause?.code ? { code: e.cause.code } : {}) }
    }
    out.hotels.push({ name, op, args, replies, calls, outcome })
  }

  await run(
    'search_by_city',
    provider,
    'searchHotels',
    [
      {
        cityCode: 'PAR',
        checkInDate: '2026-06-01',
        checkOutDate: '2026-06-03',
        adults: 2,
        rooms: 1,
        ratings: [4, 5],
      },
    ],
    [
      { body: { access_token: 'htok', expires_in: 1800, token_type: 'Bearer' } },
      {
        body: {
          data: [
            {
              hotelId: 'H1',
              name: 'Grand Paris',
              iataCode: 'PAR',
              rating: '5',
              geoCode: { latitude: 48.85, longitude: 2.35 },
              address: {
                countryCode: 'FR',
                cityName: 'Paris',
                lines: ['1 Rue', 'Apt 2'],
                postalCode: '75001',
              },
              distance: { value: 1.2, unit: 'KM' },
            },
            { hotelId: 'H2', rating: 'None' },
          ],
        },
      },
      {
        body: {
          data: [
            {
              hotel: { hotelId: 'H1' },
              offers: [
                {
                  id: 'o-hi',
                  checkInDate: '2026-06-01',
                  checkOutDate: '2026-06-03',
                  price: { total: '450.00', currency: 'EUR' },
                },
                {
                  id: 'o-lo',
                  checkInDate: '2026-06-01',
                  checkOutDate: '2026-06-03',
                  price: { total: '310.50', currency: 'EUR' },
                },
              ],
            },
          ],
        },
      },
    ],
  )
  await run(
    'search_by_geo_enrichment_fail',
    provider,
    'searchHotels',
    [
      {
        location: { lat: 48.85, lon: 2.35, radius: 5 },
        checkInDate: '2026-06-01',
        checkOutDate: '2026-06-03',
      },
    ],
    [
      { body: { data: [{ hotelId: 'H3', name: 'Seine Inn' }] } },
      { status: 500, body: { errors: [{ detail: 'transient' }] } },
    ],
  )
  await run(
    'get_offers',
    provider,
    'getHotelOffers',
    ['H1', { checkInDate: '2026-06-01', checkOutDate: '2026-06-03', adults: 2 }],
    [
      {
        body: {
          data: [
            {
              hotel: { hotelId: 'H1' },
              offers: [
                {
                  id: 'ho-1',
                  checkInDate: '2026-06-01',
                  checkOutDate: '2026-06-03',
                  rateCode: 'RAC',
                  guests: { adults: 2 },
                  room: { description: { text: 'Deluxe King' } },
                  price: { total: '220.00', currency: 'EUR' },
                  policies: { cancellations: [{ numberOfNights: 0 }] },
                },
                {
                  id: 'ho-2',
                  checkInDate: '2026-06-01',
                  checkOutDate: '2026-06-03',
                  price: { total: '180.00', currency: 'EUR' },
                  policies: { cancellations: [{ numberOfNights: 1 }] },
                },
              ],
            },
          ],
        },
      },
    ],
  )
  await run(
    'book_not_supported',
    provider,
    'bookHotel',
    ['ho-1', { firstName: 'A', lastName: 'B', email: 'a@b.c' }],
    [],
  )
  await run(
    'bad_dates',
    provider,
    'searchHotels',
    [{ cityCode: 'PAR', checkInDate: 'bad', checkOutDate: '2026-06-03' }],
    [],
  )
  await run(
    'missing_area',
    provider,
    'searchHotels',
    [{ checkInDate: '2026-06-01', checkOutDate: '2026-06-03' }],
    [],
  )
  await run(
    'upstream_detail',
    provider,
    'getHotelOffers',
    ['H1', { checkInDate: '2026-06-01', checkOutDate: '2026-06-03' }],
    [{ status: 400, body: { errors: [{ detail: 'Invalid hotel' }] } }],
  )
  const noCreds = createProvider({
    baseUrl: 'https://amadeus.test',
    clientId: '',
    clientSecret: '',
  })
  await run(
    'missing_creds',
    noCreds,
    'getHotelOffers',
    ['H1', { checkInDate: '2026-06-01', checkOutDate: '2026-06-03' }],
    [],
  )
  const badAuth = createProvider({
    baseUrl: 'https://amadeus.test',
    clientId: 'cid',
    clientSecret: 'bad',
  })
  await run(
    'mint_fail',
    badAuth,
    'getHotelOffers',
    ['H1', { checkInDate: '2026-06-01', checkOutDate: '2026-06-03' }],
    [{ status: 401, body: {} }],
  )
}

// 3. @molecule/api-travel-amadeus
{
  const { createProvider } = await import('@molecule/api-travel-amadeus')
  const config = {
    baseUrl: 'https://amadeus.test',
    clientId: 'cid',
    clientSecret: 'csec',
    timeout: 4000,
  }
  const provider = createProvider(config)

  async function run(name, target, op, args, routeMap) {
    const calls = []
    globalThis.fetch = makeMockFetch((url, method) => {
      for (const [pattern, reply] of Object.entries(routeMap)) {
        if (url.includes(pattern)) return reply
      }
      return { status: 404, body: { errors: [{ detail: `Unhandled ${method} ${url}` }] } }
    }, calls)
    let outcome
    try {
      outcome = { result: await target[op](...args) }
    } catch (e) {
      outcome = {
        error: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.status !== undefined ? { status: e.status } : {}),
      }
    }
    out.travel.push({ name, op, args, routeMap, calls, outcome })
  }

  await run(
    'full_trip',
    provider,
    'searchTripOptions',
    [
      {
        origin: 'NYC',
        destination: 'PAR',
        departureDate: '2026-07-01',
        returnDate: '2026-07-05',
        travelers: { adults: 2, children: 1 },
        includeFlights: true,
        includeHotels: true,
        includeActivities: true,
        maxResultsPerCategory: 2,
      },
    ],
    {
      '/v1/security/oauth2/token': {
        body: { access_token: 'ttok', expires_in: 1800, token_type: 'Bearer' },
      },
      '/v2/shopping/flight-offers': {
        body: {
          data: [
            {
              id: 'tf-1',
              itineraries: [
                {
                  duration: 'PT7H10M',
                  segments: [
                    {
                      departure: { iataCode: 'JFK', at: '2026-07-01T18:00:00' },
                      arrival: { iataCode: 'CDG', at: '2026-07-02T07:10:00', terminal: '2E' },
                      carrierCode: 'AF',
                      number: '11',
                      duration: 'PT7H10M',
                    },
                  ],
                },
              ],
              price: { total: '650.00', currency: 'USD' },
            },
          ],
        },
      },
      '/v1/reference-data/locations/hotels/by-city': { body: { data: [{ hotelId: 'TH1' }] } },
      '/v3/shopping/hotel-offers': {
        body: {
          data: [
            {
              hotel: { hotelId: 'TH1', name: 'Hotel Lumiere', rating: '4' },
              offers: [
                {
                  id: 'tho-1',
                  checkInDate: '2026-07-01',
                  checkOutDate: '2026-07-05',
                  room: { description: { text: 'Suite' } },
                  price: { total: '800.00', currency: 'EUR' },
                  policies: { cancellations: [] },
                },
              ],
            },
          ],
        },
      },
      '/v1/reference-data/locations/cities': {
        body: { data: [{ iataCode: 'PAR', geoCode: { latitude: 48.85, longitude: 2.35 } }] },
      },
      '/v1/shopping/activities': {
        body: {
          data: [
            {
              id: 'act-1',
              name: 'Louvre Tour',
              shortDescription: 'Skip the line',
              geoCode: { latitude: 48.86, longitude: 2.33 },
              pictures: ['https://img.test/louvre.jpg'],
              bookingLink: 'https://book.test/louvre',
              minimumDuration: '2 hours',
              price: { amount: '55.00', currencyCode: 'EUR' },
            },
          ],
        },
      },
    },
  )
  await run(
    'one_way_no_hotels',
    provider,
    'searchTripOptions',
    [
      {
        origin: 'NYC',
        destination: 'PAR',
        departureDate: '2026-07-01',
        includeFlights: false,
        includeHotels: true,
      },
    ],
    {},
  )
  await run(
    'activities_point',
    provider,
    'searchActivities',
    [{ destination: { lat: 48.85, lon: 2.35 }, maxResults: 1 }],
    {
      '/v1/shopping/activities': {
        body: {
          data: [
            {
              id: 'a1',
              name: 'Walk',
              description: 'City walk',
              price: { amount: '20.00', currencyCode: 'EUR' },
            },
            { id: 'a2', name: 'Cruise', price: { amount: '35.00', currencyCode: 'EUR' } },
          ],
        },
      },
    },
  )
  await run(
    'cars_empty',
    provider,
    'searchCars',
    [{ location: 'PAR', pickupDate: '2026-07-01', dropoffDate: '2026-07-05' }],
    {},
  )
  await run('upstream_error', provider, 'searchActivities', [{ destination: { lat: 1, lon: 2 } }], {
    '/v1/shopping/activities': { status: 503, body: { errors: [{ detail: 'Down' }] } },
  })
  const noCreds = createProvider({
    baseUrl: 'https://amadeus.test',
    clientId: '',
    clientSecret: '',
  })
  await run('missing_creds', noCreds, 'searchActivities', [{ destination: 'PAR' }], {})
  const badAuth = createProvider({
    baseUrl: 'https://amadeus.test',
    clientId: 'cid',
    clientSecret: 'bad',
  })
  await run('mint_fail', badAuth, 'searchActivities', [{ destination: 'PAR' }], {
    '/v1/security/oauth2/token': { status: 401, body: {} },
  })
}

const fromAddr = {
  name: 'Sender',
  street1: '100 Main St',
  city: 'Austin',
  state: 'TX',
  postalCode: '78701',
  country: 'US',
}
const toAddr = {
  name: 'Buyer',
  company: 'Acme',
  street1: '200 Oak Ave',
  street2: 'Ste 4',
  city: 'Seattle',
  state: 'WA',
  postalCode: '98101',
  country: 'US',
  phone: '555-0100',
  email: 'b@acme.test',
}

// 4. @molecule/api-shipping-easypost
{
  const ep = await import('@molecule/api-shipping-easypost')
  async function run(name, env, op, args, replies) {
    const prevKey = process.env.EASYPOST_API_KEY
    const prevUrl = process.env.EASYPOST_API_URL
    if (env.EASYPOST_API_KEY === undefined) delete process.env.EASYPOST_API_KEY
    else process.env.EASYPOST_API_KEY = env.EASYPOST_API_KEY
    if (env.EASYPOST_API_URL === undefined) delete process.env.EASYPOST_API_URL
    else process.env.EASYPOST_API_URL = env.EASYPOST_API_URL
    const calls = []
    globalThis.fetch = makeMockFetch(replies, calls)
    let outcome
    try {
      const res = await ep.provider[op](...args)
      outcome = { result: res === undefined ? null : res }
    } catch (e) {
      outcome = { error: e.message.replace(/(returned invalid JSON: ).*/, '$1<PARSE_ERROR>') }
    } finally {
      if (prevKey === undefined) delete process.env.EASYPOST_API_KEY
      else process.env.EASYPOST_API_KEY = prevKey
      if (prevUrl === undefined) delete process.env.EASYPOST_API_URL
      else process.env.EASYPOST_API_URL = prevUrl
    }
    out.easypost.push({ name, env, op, args, replies, calls, outcome })
  }

  const epEnv = {
    EASYPOST_API_KEY: 'EZTKtestsecret123',
    EASYPOST_API_URL: 'https://easypost.test/v2/',
  }
  await run('carriers', epEnv, 'listSupportedCarriers', [], [])
  await run(
    'create_shipment_metric',
    epEnv,
    'createShipment',
    [
      {
        from: fromAddr,
        to: toAddr,
        parcels: [
          {
            length: 25.4,
            width: 12.7,
            height: 5.08,
            distanceUnit: 'cm',
            weight: 1,
            massUnit: 'kg',
          },
        ],
      },
    ],
    [
      {
        body: {
          id: 'shp_1',
          rates: [
            {
              id: 'rate_1',
              carrier: 'USPS',
              service: 'Priority',
              rate: '8.95',
              currency: 'USD',
              delivery_days: 2,
              delivery_date: '2026-06-05T12:00:00Z',
            },
            { id: 'rate_2', carrier: 'UPS', service: 'Ground', rate: '12.00', currency: 'USD' },
          ],
        },
      },
    ],
  )
  await run(
    'get_rates_default_units',
    epEnv,
    'getRates',
    [{ from: fromAddr, to: toAddr, parcels: [{ length: 10, width: 6, height: 4, weight: 2 }] }],
    [
      {
        body: {
          id: 'shp_2',
          rates: [
            {
              id: 'rate_3',
              carrier: 'FedEx',
              service: '2Day',
              rate: '15.00',
              currency: 'USD',
              est_delivery_days: 2,
            },
          ],
        },
      },
    ],
  )
  await run(
    'create_label',
    epEnv,
    'createLabel',
    [
      'shp_1',
      {
        carrier: 'usps',
        service: 'Priority',
        amount: { amount: '8.95', currency: 'USD' },
        rateId: 'rate_1',
      },
    ],
    [
      {
        body: {
          id: 'shp_1',
          tracking_code: '9400111899',
          postage_label: { label_url: 'https://labels.test/1.png' },
          selected_rate: {
            id: 'rate_1',
            carrier: 'USPS',
            service: 'Priority',
            rate: '8.95',
            currency: 'USD',
          },
        },
      },
    ],
  )
  await run('void_label', epEnv, 'voidLabel', ['shp_1'], [{ body: { status: 'submitted' } }])
  await run(
    'track_package',
    epEnv,
    'trackPackage',
    ['usps', '9400111899'],
    [
      {
        body: {
          carrier: 'USPS',
          tracking_code: '9400111899',
          status: 'in_transit',
          est_delivery_date: '2026-06-06T18:00:00Z',
          tracking_details: [
            {
              datetime: '2026-06-03T10:00:00Z',
              status: 'pre_transit',
              message: 'Label created',
              tracking_location: { city: 'Austin', state: 'TX', country: 'US' },
            },
            { status: 'cancelled', message: 'Exception' },
          ],
        },
      },
    ],
  )
  await run(
    'no_parcels',
    epEnv,
    'createShipment',
    [{ from: fromAddr, to: toAddr, parcels: [] }],
    [],
  )
  await run(
    'multi_parcel_error',
    epEnv,
    'createShipment',
    [
      {
        from: fromAddr,
        to: toAddr,
        parcels: [
          { length: 1, width: 1, height: 1, weight: 1 },
          { length: 2, width: 2, height: 2, weight: 2 },
        ],
      },
    ],
    [],
  )
  await run(
    'missing_rate_id',
    epEnv,
    'createLabel',
    [
      'shp_1',
      { carrier: 'usps', service: 'Priority', amount: { amount: '8.95', currency: 'USD' } },
    ],
    [],
  )
  await run('missing_key', {}, 'voidLabel', ['shp_1'], [])
  await run(
    'api_error_redacted',
    epEnv,
    'voidLabel',
    ['shp_1'],
    [{ status: 401, body: 'Bad key EZTKtestsecret123 Basic abc==' }],
  )
  await run(
    'network_error_redacted',
    epEnv,
    'voidLabel',
    ['shp_1'],
    [{ throwError: 'connect fail EZTKtestsecret123' }],
  )
  await run('invalid_json', epEnv, 'voidLabel', ['shp_1'], [{ status: 200, body: 'not-json' }])
  await run(
    'bad_unit',
    epEnv,
    'createShipment',
    [
      {
        from: fromAddr,
        to: toAddr,
        parcels: [{ length: 1, width: 1, height: 1, distanceUnit: 'm', weight: 1 }],
      },
    ],
    [],
  )
}

// 5. @molecule/api-shipping-shippo
{
  const sp = await import('@molecule/api-shipping-shippo')
  async function run(name, env, op, args, replies) {
    const prevKey = process.env.SHIPPO_API_KEY
    const prevUrl = process.env.SHIPPO_API_URL
    if (env.SHIPPO_API_KEY === undefined) delete process.env.SHIPPO_API_KEY
    else process.env.SHIPPO_API_KEY = env.SHIPPO_API_KEY
    if (env.SHIPPO_API_URL === undefined) delete process.env.SHIPPO_API_URL
    else process.env.SHIPPO_API_URL = env.SHIPPO_API_URL
    const calls = []
    globalThis.fetch = makeMockFetch(replies, calls)
    let outcome
    try {
      const res = await sp.provider[op](...args)
      outcome = { result: res === undefined ? null : res }
    } catch (e) {
      outcome = { error: e.message.replace(/(returned invalid JSON: ).*/, '$1<PARSE_ERROR>') }
    } finally {
      if (prevKey === undefined) delete process.env.SHIPPO_API_KEY
      else process.env.SHIPPO_API_KEY = prevKey
      if (prevUrl === undefined) delete process.env.SHIPPO_API_URL
      else process.env.SHIPPO_API_URL = prevUrl
    }
    out.shippo.push({ name, env, op, args, replies, calls, outcome })
  }

  const spEnv = { SHIPPO_API_KEY: 'shippo_test_secret999', SHIPPO_API_URL: 'https://shippo.test/' }
  await run('carriers', spEnv, 'listSupportedCarriers', [], [])
  await run(
    'create_shipment_multi',
    spEnv,
    'createShipment',
    [
      {
        from: fromAddr,
        to: toAddr,
        parcels: [
          { length: 10, width: 8, height: 4, weight: 2.5 },
          { length: 20, width: 15, height: 10, distanceUnit: 'cm', weight: 500, massUnit: 'g' },
        ],
      },
    ],
    [
      {
        body: {
          object_id: 'sp_shp_1',
          rates: [
            {
              object_id: 'sp_rate_1',
              provider: 'UPS',
              servicelevel: { name: 'UPS Ground', token: 'ups_ground' },
              amount: '11.20',
              currency: 'USD',
              estimated_days: 3,
            },
            {
              object_id: 'sp_rate_2',
              provider: 'USPS',
              servicelevel: { token: 'usps_priority' },
              amount: '9.10',
              currency: 'USD',
            },
          ],
        },
      },
    ],
  )
  await run(
    'get_rates',
    spEnv,
    'getRates',
    [{ from: fromAddr, to: toAddr, parcels: [{ length: 5, width: 5, height: 5, weight: 1 }] }],
    [{ body: { object_id: 'sp_shp_2', rates: [] } }],
  )
  await run(
    'create_label_ok',
    spEnv,
    'createLabel',
    [
      'sp_shp_1',
      {
        carrier: 'UPS',
        service: 'UPS Ground',
        amount: { amount: '11.20', currency: 'USD' },
        rateId: 'sp_rate_1',
      },
    ],
    [
      {
        body: {
          object_id: 'tx_1',
          status: 'SUCCESS',
          tracking_number: '1Z999',
          label_url: 'https://shippo.test/lbl.pdf',
        },
      },
    ],
  )
  await run(
    'create_label_tx_fail',
    spEnv,
    'createLabel',
    [
      'sp_shp_1',
      {
        carrier: 'UPS',
        service: 'UPS Ground',
        amount: { amount: '11.20', currency: 'USD' },
        rateId: 'sp_rate_1',
      },
    ],
    [
      {
        body: {
          object_id: 'tx_2',
          status: 'ERROR',
          messages: [{ text: 'Bad address shippo_test_secret999' }],
        },
      },
    ],
  )
  await run(
    'void_label',
    spEnv,
    'voidLabel',
    ['tx_1'],
    [{ body: { object_id: 'ref_1', status: 'QUEUED' } }],
  )
  await run(
    'track_package',
    spEnv,
    'trackPackage',
    ['UPS', '1Z 999'],
    [
      {
        body: {
          carrier: 'UPS',
          tracking_number: '1Z 999',
          eta: '2026-06-07T15:00:00Z',
          tracking_status: { status: 'TRANSIT' },
          tracking_history: [
            {
              status: 'PRE_TRANSIT',
              status_details: 'Info received',
              status_date: '2026-06-04T09:00:00Z',
              location: { city: 'Austin', state: 'TX', country: 'US' },
            },
            { status: 'RETURNED', status_details: 'Returned' },
          ],
        },
      },
    ],
  )
  await run(
    'no_parcels',
    spEnv,
    'createShipment',
    [{ from: fromAddr, to: toAddr, parcels: [] }],
    [],
  )
  await run(
    'missing_rate_id',
    spEnv,
    'createLabel',
    ['sp_shp_1', { carrier: 'ups', service: 'Ground', amount: { amount: '1', currency: 'USD' } }],
    [],
  )
  await run('missing_key', {}, 'voidLabel', ['tx_1'], [])
  await run(
    'api_error_redacted',
    spEnv,
    'voidLabel',
    ['tx_1'],
    [{ status: 403, body: 'Denied ShippoToken shippo_test_secret999' }],
  )
  await run(
    'network_error_redacted',
    spEnv,
    'voidLabel',
    ['tx_1'],
    [{ throwError: 'timeout shippo_test_secret999' }],
  )
  await run('invalid_json', spEnv, 'voidLabel', ['tx_1'], [{ status: 200, body: 'not-json' }])
}

console.log(JSON.stringify(out))
