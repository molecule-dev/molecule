const kind = process.argv[2]
const { createProvider } = await import('@molecule/api-geolocation-' + kind)
const location = { lat: 45, lng: -74 }
const viewport = { northeast: { lat: 46, lng: -73 }, southwest: { lat: 44, lng: -75 } }
const geometry = { coordinates: [-74, 45] }
const address = '5, Main St & Park'
const props = {
  housenumber: '5',
  street: 'Main St',
  name: 'Café',
  city: 'Montréal',
  state: 'Québec',
  country: 'Canada',
  countrycode: 'ca',
  district: 'Mile End',
  postcode: '000',
  osm_type: 'W',
  osm_id: 77,
  extent: [-75, 46, -73, 44],
}
const nom = {
  place_id: 7,
  name: 'Café',
  lat: '45',
  lon: '-74',
  display_name: address,
  address: {
    house_number: '5',
    road: 'Main St',
    town: 'Montréal',
    country: 'Canada',
    country_code: 'ca',
    suburb: 'Mile End',
  },
  boundingbox: ['44', '46', '-75', '-73'],
}
const fixtures = {
  photon: {
    features: [
      { geometry, properties: props },
      { geometry, properties: { city: ['Paris'], countrycode: 'fr' } },
      { geometry, properties: {} },
      {},
    ],
  },
  nominatim: [nom, { place_id: 8, lat: '3.2', lon: '1', display_name: address }],
  google: {
    status: 'OK',
    results: [
      {
        geometry: { location, viewport },
        address_components: [
          ['country', 'Canada', 'CA'],
          ['sublocality_level_1', 'Montréal', 'MTL'],
          ['administrative_area_level_1', 'Québec', 'QC'],
        ].map(([t, long_name, short_name]) => ({ types: [t], long_name, short_name })),
        place_id: 'p1',
        formatted_address: address,
      },
    ],
    predictions: [1, 2].map((n) => ({
      place_id: 'p' + n,
      structured_formatting: { main_text: 'Main', secondary_text: 'City' },
      description: address,
    })),
    timeZoneId: 'America/Toronto',
    timeZoneName: 'Eastern',
    rawOffset: -18000,
    dstOffset: 3600,
  },
  mapbox: {
    features: [
      {
        geometry,
        bbox: [-75, 44, -73, 46],
        properties: {
          name: 'Café',
          mapbox_id: 'mb',
          full_address: address,
          context: {
            address: { name: 'Main', address_number: '5' },
            country: { name: 'Canada', country_code: 'ca' },
            place: { name: 'Montréal' },
            region: { name: 'Québec', region_code: 'QC' },
          },
        },
      },
      { geometry, properties: { name: 'Unknown' } },
    ],
    suggestions: [
      { mapbox_id: 'p1', name: 'Main', place_formatted: 'City', full_address: address },
      { mapbox_id: 'p2', name: 'Other' },
    ],
  },
}
const config = {
  baseUrl: 'http://localhost',
  apiKey: 'test',
  accessToken: 'test',
  userAgent: 'test-client',
  email: 'team@example.test',
  language: 'en',
  country: 'CA',
  region: 'CA',
  limit: 60,
  countryCodes: ['ca'],
}
const provider = createProvider(config)
const rows = []
const options = {
  location,
  radius: 1000,
  language: 'fr',
  countries: ['CA', 'US'],
  limit: 1,
  sessionToken: 'session',
}
for (const [op, args] of [
  ['geocode', [address]],
  ['reverseGeocode', [45, -74]],
  ['autocomplete', ['Main']],
  ['autocomplete', ['Main', options]],
  ...(kind === 'google' ? [['getTimezone', [45, -74]]] : []),
]) {
  const normal = kind === 'nominatim' && op === 'reverseGeocode' ? nom : fixtures[kind]
  for (const [status, body] of [
    [200, normal],
    [503, {}],
    ...(kind === 'google'
      ? [
          [200, { status: 'ZERO_RESULTS' }],
          [200, { status: 'DENIED', error_message: 'quota' }],
        ]
      : []),
    ...(kind === 'nominatim' && op === 'reverseGeocode' ? [[200, { error: 'missing' }]] : []),
  ]) {
    const row = { op, args, status, body }
    globalThis.fetch = async (input, init) => {
      const url = new URL(input)
      row.path = url.pathname
      row.query = Object.fromEntries(url.searchParams)
      row.ua = new Headers(init.headers).get('user-agent')
      return Response.json(body, { status })
    }
    try {
      row.value = await provider[op](...args)
    } catch (e) {
      row.error = e.message
    }
    rows.push(row)
  }
}
const distances = [undefined, 'mi', 'km'].map((unit) => [
  unit,
  provider.distance(location, { lat: 40, lng: -70 }, unit),
])
console.log(JSON.stringify({ rows, distances }))
