import * as p from '@molecule/api-geolocation-photon'
import * as n from '@molecule/api-geolocation-nominatim'
const rows = []
const nom = [
  {
    lat: '46.5',
    lon: '-2.7',
    display_name: 'Market, Park, Country',
    name: 'Market',
    place_id: 12,
    address: {
      house_number: '2',
      road: 'St',
      town: 'Town',
      state: 'State',
      'ISO3166-2-lvl4': 'XX-AA',
      country_code: 'ca',
      country: 'Canada',
      postcode: '001',
      county: 'abc',
      suburb: 'S',
    },
    boundingbox: ['0', '10', '1', '11'],
  },
  { lat: '0', lon: '1', display_name: 'Nowhere, Anywhere', place_id: 22 },
  {
    lat: '3',
    lon: '4',
    place_id: 3,
    display_name: '3 Street',
    address: { village: 'V', neighbourhood: 'N', 'ISO3166-2-lvl4': 'US-PA' },
  },
]
const features = [
  {
    geometry: { coordinates: [-2.7, 46.5] },
    properties: {
      name: 'Market',
      city: ['', 'Town'],
      state: 'State',
      country: 'Canada',
      countrycode: 'ca',
      district: 'S',
      street: 'St',
      housenumber: '2',
      postcode: '001',
      extent: [1, 10, 11, 0],
      osm_id: '42',
      osm_type: 'W',
    },
  },
  { geometry: { coordinates: [1, 0] } },
  {
    geometry: { coordinates: [3, 4] },
    properties: {
      countrycode: 'US',
      name: '3 Street',
      street: 'Street',
      housenumber: '3',
      extent: [0, 1],
    },
  },
  { geometry: { coordinates: [1, 'none'] } },
  {},
]
for (const photon of [true, false]) {
  for (const config of [
    { userAgent: 'test' },
    {
      baseUrl: 'https://mock.example///',
      language: 'de',
      email: 'a@example.org',
      countryCodes: ['CA', 'DE'],
      userAgent: 'App/1.0',
      limit: 60,
    },
    { language: 'en', userAgent: 'fixture', limit: 0 },
  ]) {
    const api = (photon ? p : n).createProvider(config)
    for (const op of ['geocode', 'reverseGeocode', 'autocomplete'])
      for (const opts of [
        {},
        { limit: 4, language: 'zh', countries: ['US'], location: { lat: 0, lng: 1 }, radius: 50 },
        { countries: [], limit: 80, location: { lat: 45, lng: -1 } },
      ]) {
        for (const status of [200, 404, 429]) {
          const payload = photon
            ? { features }
            : op === 'reverseGeocode'
              ? opts.limit === 4
                ? { error: 'not found' }
                : nom[0]
              : nom
          const row = { photon, config, op, opts, status, payload, outcome: {}, calls: [] }
          globalThis.fetch = async (url, init) => {
            row.calls.push({ url, headers: init.headers })
            return Response.json(payload, { status })
          }
          try {
            row.outcome.result =
              op === 'reverseGeocode'
                ? await api[op](46.5, -2.7)
                : await api[op]('a+b & café', opts)
          } catch (e) {
            row.outcome.error = e.message
          }
          row.distance = api.distance(
            { lat: 46.5, lng: -2.7 },
            { lat: -5, lng: 28 },
            status === 200 ? 'mi' : 'km',
          )
          rows.push(row)
        }
      }
  }
}
console.log(JSON.stringify(rows))
