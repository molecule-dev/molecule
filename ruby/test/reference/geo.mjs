const config = {
  apiKey: 'sample',
  accessToken: 'sample',
  userAgent: 'Molecule Test',
  language: 'de',
  countryCodes: ['DE'],
  country: 'DE',
  region: 'de',
  email: 'sample@example.org',
  limit: 70,
  timeout: 1234,
}
const from = { lat: 50.5, lng: -3.5 },
  to = { lat: 30.3, lng: 90.7 }
const options = {
  language: 'fr',
  radius: 1200,
  location: from,
  countries: ['de', 'GB'],
  sessionToken: 'session',
  limit: 12,
}
const address = 'Café + A & B'
const geometry = { coordinates: [-3.5, 50.5] }
const osm = {
  place_id: 40,
  lat: '50.5',
  lon: '-3.5',
  display_name: 'Market, UK',
  address: {
    house_number: '8',
    town: 'Town',
    road: 'Road',
    suburb: 'Area',
    country_code: 'gb',
    'ISO3166-2-lvl4': 'GB-EX',
  },
  boundingbox: ['50', '51', '-4', '-3'],
}
const point = {
  geometry,
  properties: {
    name: 'Market',
    street: 'Lane',
    housenumber: '15',
    osm_id: '42',
    osm_type: 'N',
    countrycode: 'de',
    city: [null, 'Berlin'],
    country: 'Germany',
    extent: [-4, 51, -3, 50],
  },
}
const location = {
  mapbox_id: 'mb',
  name: 'Market',
  full_address: 'Market, Hamburg',
  place_formatted: 'Hamburg',
  context: {
    country: { country_code: 'de' },
    region: { region_code: 'HH' },
    address: { street_number: '8', name: 'Road' },
  },
}
const google = {
  status: 'OK',
  results: [
    {
      place_id: 'place',
      formatted_address: 'Address',
      address_components: [
        { types: ['country'], long_name: 'Germany', short_name: 'DE' },
        { types: ['sublocality_level_1'], long_name: 'City' },
      ],
      geometry: { location: from, viewport: { northeast: from, southwest: to } },
    },
  ],
  predictions: [
    {
      place_id: 'g',
      description: 'Market',
      structured_formatting: { main_text: 'Market', secondary_text: 'Hamburg' },
    },
  ],
  timeZoneId: 'Europe/Berlin',
  timeZoneName: 'Central European Time',
  rawOffset: 3600,
  dstOffset: 0,
}
const bodies = {
  google,
  mapbox: {
    features: [
      { geometry, properties: location, bbox: [-4, 50, -3, 51] },
      { geometry, properties: { name: 'Fallback' } },
    ],
    suggestions: [location, { name: 'Fallback', mapbox_id: 'id' }],
  },
  photon: {
    features: [
      point,
      { geometry, properties: { countrycode: 'GB' } },
      { geometry: { coordinates: ['invalid', 4] } },
      {},
    ],
  },
  nominatim: [osm, { ...osm, place_id: 5, address: undefined, name: 'Custom' }],
}
Date.now = () => 1700000000000
const results = {}
for (const [id, body] of Object.entries(bodies)) {
  const { createProvider } = await import('@molecule/api-geolocation-' + id)
  const p = createProvider(config)
  const cases = []
  async function run(method, args, data = body, status = 200) {
    const calls = []
    globalThis.fetch = async (url, opts) => {
      calls.push([url, opts.headers ?? {}])
      return Response.json(data, { status })
    }
    let result
    try {
      result = await p[method](...args)
    } catch (e) {
      result = { error: e.message }
    }
    cases.push({ method, args, data, status, calls, result })
  }
  await run('geocode', [address])
  await run('reverseGeocode', Object.values(from), id === 'nominatim' ? osm : body)
  await run('autocomplete', [address])
  await run('autocomplete', [address, options])
  await run(
    'geocode',
    [address],
    id === 'google' ? { status: 'ZERO_RESULTS' } : id === 'nominatim' ? [] : {},
  )
  await run('geocode', [address], {}, 503)
  if (id === 'nominatim') await run('reverseGeocode', [0, 0], { error: 'not found' })
  if (id === 'google') {
    await run('getTimezone', Object.values(from))
    for (const method of ['geocode', 'getTimezone', 'autocomplete'])
      await run(method, method === 'getTimezone' ? [0, 0] : [address], {
        status: 'DENIED',
        error_message: 'Authorization failed',
      })
  }
  results[id] = {
    cases,
    distances: [undefined, 'mi', 'km'].map((unit) => p.distance(from, to, unit)),
  }
}
console.log(JSON.stringify({ config, results, from, to }))
