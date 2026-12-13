const out = {}
for (const kind of ['nominatim', 'photon']) {
  const { createProvider } = await import('@molecule/api-geolocation-' + kind)
  const config = {
    language: 'en',
    countryCodes: ['US'],
    email: 'app@example.test',
    limit: 63,
    userAgent: 'test-geocoder',
    timeout: 2000,
  }
  const p = createProvider(config)
  const photon = kind === 'photon'
  const nom = [
    {
      lat: '10.5',
      lon: '20.5',
      display_name: 'Street, City',
      name: 'Place',
      address: {
        house_number: '1',
        road: 'Street',
        town: 'City',
        country: 'Country',
        country_code: 'us',
        postcode: '0000',
        state: 'ST',
        'ISO3166-2-lvl4': 'US-CA',
        suburb: 'Area',
        county: 'County',
      },
      place_id: 7,
      boundingbox: ['9', '11', '19', '21'],
    },
    { lat: '1', lon: '2', display_name: 'Other', place_id: 10 },
  ]
  const ph = {
    features: [
      {
        geometry: { coordinates: [20.5, 10.5] },
        properties: {
          housenumber: '1',
          street: 'Street',
          name: ['', 'Place'],
          city: 'City',
          state: 'ST',
          country: 'Country',
          countrycode: 'us',
          postcode: '0000',
          county: 'County',
          district: 'Area',
          osm_type: 'W',
          osm_id: 7,
          extent: [19, 11, 21, 9],
        },
      },
      { geometry: { coordinates: ['2', '1'] }, properties: { name: 'Other', countrycode: 'ca' } },
      { geometry: { coordinates: ['bad', 3] } },
    ],
  }
  const cases = []
  for (const [method, args, status = 200] of [
    ['geocode', ['Café + Street']],
    ['reverseGeocode', [10.5, 20.5]],
    ['reverseGeocode', [0, 0]],
    ['autocomplete', ['Town']],
    [
      'autocomplete',
      [
        'Other',
        {
          limit: 20,
          countries: ['ca'],
          language: 'fr',
          location: { lat: 40, lng: -73 },
          radius: 1000,
        },
      ],
    ],
    ['geocode', ['failure'], 429],
    [
      'distance',
      [
        { lat: 10, lng: 15 },
        { lat: 39, lng: -55 },
      ],
    ],
    ['distance', [{ lat: -5, lng: 9 }, { lat: 20, lng: 36 }, 'mi']],
  ]) {
    const reverse = method === 'reverseGeocode'
    const data = photon
      ? reverse && !args[0]
        ? {}
        : ph
      : reverse
        ? args[0]
          ? nom[0]
          : { error: 'not found' }
        : nom
    const row = { method, args, status, data }
    globalThis.fetch = async (url, { headers }) => {
      row.url = url
      row.headers = headers
      return new Response(JSON.stringify(data), { status })
    }
    try {
      row.result = await p[method](...args)
    } catch (e) {
      row.error = e.message
    }
    cases.push(row)
  }
  out[kind] = { config, cases }
}
console.log(JSON.stringify(out))
