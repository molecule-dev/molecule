import * as g from '@molecule/api-geolocation-google'
import * as m from '@molecule/api-geolocation-mapbox'
const rows = []
Date.now = () => 1750000000000
const address_components = [
  'street_number',
  'route',
  'sublocality_level_1',
  'administrative_area_level_1',
  'country',
  'postal_code',
  'administrative_area_level_2',
  'neighborhood',
].map((type, i) => ({ types: [type], short_name: 's' + i, long_name: 'long' + i }))
const bounds = { northeast: { lat: 52, lng: 4 }, southwest: { lat: 51, lng: 3 } }
const location = { lat: 51.5, lng: 3.1 }
const results = [
  {
    formatted_address: 'Test, NL',
    geometry: { location, viewport: bounds },
    place_id: 'x',
    address_components,
  },
  { geometry: { location }, formatted_address: 't', place_id: 'y', address_components: [] },
]
const predictions = results.map((r, i) => ({
  place_id: r.place_id,
  description: r.formatted_address,
  structured_formatting: { main_text: 'main', ...(i && { secondary_text: 'second' }) },
}))
const context = {
  address: { address_number: '2', name: 'St' },
  region: { name: 'CA', region_code: 'US-CA' },
  country: { country_code: 'us', name: 'USA' },
  district: { name: 'D' },
  postcode: { name: '10000' },
  place: { name: 'City' },
}
const suggestions = [
  { mapbox_id: 'x', name: 'one', full_address: 'xx', place_formatted: 'X' },
  { mapbox_id: 'y', name: 'two' },
]
const features = suggestions.map((s, i) => ({
  properties: { ...s, ...(i === 0 && { context }) },
  geometry: { coordinates: [2, 3] },
  ...(i === 0 && { bbox: [1, 2, 3, 4] }),
}))
for (const google of [true, false]) {
  for (const config of [
    { apiKey: 'fixture', accessToken: 'test' },
    {
      apiKey: 'fixture',
      accessToken: 'test',
      language: 'de',
      region: 'CA',
      country: 'GB',
      baseUrl: 'https://test.example/path',
    },
  ]) {
    const provider = (google ? g : m).createProvider(config)
    for (const op of [
      'geocode',
      'reverseGeocode',
      'autocomplete',
      ...(google ? ['getTimezone'] : []),
    ])
      for (const options of [
        {},
        {
          language: 'es',
          location,
          radius: 200,
          limit: 1,
          countries: ['US', 'CA'],
          sessionToken: 'session',
        },
        { limit: 40, countries: [] },
      ]) {
        for (const [status, payload] of [
          [
            200,
            {
              status: 'OK',
              predictions,
              results,
              features,
              suggestions,
              timeZoneId: 'UTC',
              timeZoneName: 'UTC',
              rawOffset: 0,
              dstOffset: 0,
            },
          ],
          [200, { status: 'ZERO_RESULTS' }],
          [200, { status: 'DENIED', error_message: 'err' }],
          [200, {}],
          [500, {}],
        ]) {
          const row = { google, config, op, options, status, payload, outcome: {}, calls: [] }
          globalThis.fetch = async (url, init) => {
            row.calls.push(url)
            return Response.json(payload, { status })
          }
          try {
            row.outcome.result = ['reverseGeocode', 'getTimezone'].includes(op)
              ? await provider[op](51.5, 3.1)
              : await provider[op]('a+b & café', options)
          } catch (e) {
            row.outcome.error = e.message
          }
          row.distance = provider.distance(
            location,
            { lat: 10, lng: -30 },
            status === 200 ? 'mi' : 'km',
          )
          rows.push(row)
        }
      }
  }
}
console.log(JSON.stringify(rows))
