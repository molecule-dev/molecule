const now = 1780000000123
Date.now = () => now
const vendors = ['google', 'mapbox', 'photon', 'nominatim']
const rows = []
let row
globalThis.fetch = async (url, options) => {
  row.url = String(url)
  row.agent = options.headers?.['User-Agent']
  return Response.json(row.response, { status: row.code })
}
for (const vendor of vendors) {
  const { createProvider } = await import('@molecule/api-geolocation-' + vendor)
  for (let i = 0; i < 48; i++) {
    const config = {
      language: i % 2 ? 'fr' : undefined,
      region: 'ca',
      country: 'de',
      countryCodes: i % 3 ? ['CA', 'US'] : undefined,
      userAgent: 'test',
      email: 'a@example.test',
      limit: i % 2 ? 70 : 5,
      apiKey: 'sample',
      accessToken: 'sample',
    }
    const api = createProvider(config)
    const options =
      i % 7
        ? {
            language: i % 3 ? 'de' : undefined,
            limit: [0, 1, 2, 12, 52, -1][i % 6],
            location: i % 2 ? { lat: 0, lng: 8.5 } : undefined,
            radius: i % 3 ? 100 : undefined,
            countries: i % 4 ? ['de', 'FR'] : [],
            sessionToken: 'session',
          }
        : undefined
    const lat = 10.125,
      lng = -13.25
    const name = 'Café ' + i
    const code = i % 2 ? 'ca' : 'de'
    const box = i % 3 ? [1.5, 2.25, 3.75, 4.125] : undefined
    const place = {
      place_id: i,
      lat: String(lat),
      lon: String(lng),
      display_name: name + ', City',
      name: i % 3 ? name : undefined,
      boundingbox: box?.map(String),
      address: {
        house_number: '12',
        road: 'Street',
        town: 'Town',
        state: 'State',
        'ISO3166-2-lvl4': 'XX-SS',
        country: 'Country',
        country_code: code,
        postcode: '099',
        county: 'County',
        suburb: 'Area',
      },
    }
    const feature = {
      geometry: { coordinates: [lng, lat] },
      properties: {
        mapbox_id: 'x',
        name,
        full_address: i % 3 ? 'Address' : undefined,
        place_formatted: i % 2 ? 'Place' : undefined,
        context: {
          address: { street_number: '9', name: 'Street' },
          place: { name: 'Town' },
          region: { name: 'State', region_code: 'SS' },
          country: { name: 'Country', country_code: code },
          postcode: { name: '099' },
          district: { name: 'County' },
          neighborhood: { name: 'Zone' },
        },
        osm_id: i % 4 ? String(i) : undefined,
        osm_type: 'N',
        housenumber: '13',
        street: i % 3 ? ['', 'Street'] : undefined,
        city: 'Town',
        state: 'State',
        country: 'Country',
        countrycode: code,
        extent: box,
        postcode: '333',
        county: 'County',
        district: 'Zone',
      },
      bbox: box,
    }
    const g = {
      geometry: {
        location: { lat, lng },
        viewport: box
          ? { northeast: { lat: 1.75, lng: 1.75 }, southwest: { lat: 0.75, lng: 0.75 } }
          : undefined,
      },
      formatted_address: name,
      place_id: 'x',
      address_components: [
        'route',
        'country',
        'administrative_area_level_1',
        'sublocality_level_1',
        'postal_code',
        'street_number',
        'neighborhood',
        'administrative_area_level_2',
      ].map((type, j) => ({ types: [type], long_name: type, short_name: 's' + j })),
    }
    const a = { lat: lat + i, lng },
      b = { lat: lat - i, lng: lng + i },
      unit = i % 2 ? 'mi' : 'km'
    for (const [op, args] of [
      ['geocode', ['Café & Street?']],
      ['reverseGeocode', [lat, lng]],
      ['autocomplete', ['A+B é', options]],
      ...(vendor === 'google' ? [['getTimezone', [lat, lng]]] : []),
    ]) {
      const response =
        vendor === 'google'
          ? {
              status: i % 6 ? 'OK' : i % 12 ? 'ZERO_RESULTS' : 'INVALID_REQUEST',
              error_message: i % 24 ? 'bad' : undefined,
              results: [g],
              predictions: [0, 1, 2].map((j) => ({
                place_id: 'id' + j,
                structured_formatting: { main_text: name, secondary_text: 'Town' },
                description: 'desc',
              })),
              timeZoneId: 'UTC',
              timeZoneName: 'UTC',
              rawOffset: 0,
              dstOffset: 0,
            }
          : vendor === 'nominatim'
            ? op === 'reverseGeocode'
              ? i % 5
                ? place
                : { error: 'unknown' }
              : [place]
            : {
                features:
                  vendor === 'photon'
                    ? [feature, { geometry: { coordinates: ['not numeric', lat] } }]
                    : [feature],
                suggestions: [feature.properties],
              }
      row = {
        vendor,
        config,
        op,
        args,
        response,
        code: i % 11 === 1 ? 429 : 200,
        a,
        b,
        unit,
        distance: api.distance(a, b, unit),
      }
      try {
        row.result = await api[op](...args)
      } catch (e) {
        row.error = e.message
      }
      rows.push(row)
    }
  }
}
process.stdout.write(JSON.stringify({ now, rows }))
