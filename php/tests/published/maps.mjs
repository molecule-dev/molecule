const out = {}
const loc = { lat: 35, lng: -75 },
  to = { lat: 48, lng: 32 }
for (const kind of ['google', 'molecule']) {
  const { createProvider } = await import('@molecule/api-geolocation-' + kind)
  const config = { apiKey: 'test-maps', language: 'en', region: 'ca' }
  const p = createProvider(config)
  const result = {
    geometry: { location: loc, viewport: { northeast: to, southwest: loc } },
    address_components: [
      'street_number',
      'route',
      'sublocality_level_1',
      'administrative_area_level_1',
      'country',
      'postal_code',
      'administrative_area_level_2',
      'neighborhood',
    ].map((type, i) => ({ types: [type], long_name: 'name' + i, short_name: 'n' + i })),
    formatted_address: 'Test',
    place_id: 'p',
  }
  const prediction = {
    place_id: 'x',
    structured_formatting: { main_text: 'Main', secondary_text: 'Street' },
    description: 'Main St',
  }
  const ok =
    kind === 'google'
      ? {
          status: 'OK',
          results: [result, { ...result, address_components: [], geometry: { location: to } }],
        }
      : [{ ...loc, formattedAddress: 'Test', components: { city: 'Test' } }]
  const cases = []
  const argsList = [
    ['geocode', ['Café & Street'], ok],
    ['reverseGeocode', [35, -75], ok],
    ['distance', [loc, to, 'mi']],
    ['distance', [loc, to]],
  ]
  if (kind === 'google')
    argsList.push(
      [
        'autocomplete',
        [
          'ST',
          {
            location: loc,
            radius: 0,
            countries: ['ca', 'us'],
            language: 'fr',
            sessionToken: 'demo',
            limit: 1,
          },
        ],
        { status: 'OK', predictions: [prediction, prediction] },
      ],
      [
        'getTimezone',
        [35, -75],
        {
          status: 'OK',
          timeZoneId: 'Test',
          timeZoneName: 'Zone',
          dstOffset: 3600,
          rawOffset: 18000,
        },
      ],
      ['geocode', ['nowhere'], { status: 'ZERO_RESULTS' }],
      ['getTimezone', [0, 0], { status: 'ZERO_RESULTS' }],
      ['reverseGeocode', [1, 2], { status: 'DENIED', error_message: 'Message' }],
      ['autocomplete', ['a'], { status: 'INVALID_REQUEST' }],
      ['geocode', ['test'], {}, 502],
    )
  else
    argsList.push(
      ['geocode', ['  ']],
      ['geocode', ['😃'.repeat(151)]],
      ['reverseGeocode', [91, 0]],
      ['reverseGeocode', [0, -181]],
      ...[401, 402, 413, 429, 503, 500].map((code) => [
        'geocode',
        ['test'],
        { error: 'reason', errorKey: 'sample' },
        code,
      ]),
    )
  for (const [method, args, data, status = 200] of argsList) {
    const c = { method, args, status, data }
    globalThis.fetch = async (url, opts) => {
      c.url = String(url).replace(/timestamp=\d+/, 'timestamp=TIME')
      c.body = opts.body ? JSON.parse(opts.body) : null
      c.auth = opts.headers?.authorization ?? ''
      return Response.json(data, { status })
    }
    try {
      c.result = await p[method](...args)
    } catch (e) {
      c.error = e.message
      c.code = e.status
      c.key = e.errorKey
    }
    cases.push(c)
  }
  out[kind] = { config, cases }
}
process.stdout.write(JSON.stringify(out))
