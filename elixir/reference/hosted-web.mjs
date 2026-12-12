import * as geo from '@molecule/api-geolocation-molecule'
import * as search from '@molecule/api-web-search-molecule'
import * as content from '@molecule/api-web-content-molecule'
const url = 'https://example.test/a'
const html = '<h1>Title</h1>'
const from = { lat: 33.5, lng: -84.21 },
  to = { lat: 44.2, lng: 17.2 }
const sets = {
  geolocation: [
    geo,
    geo.GEOCODING_SERVICE_LIMITS,
    [
      ['geocode', ['  London  ']],
      ['geocode', ['']],
      ['geocode', ['  ']],
      ['geocode', ['🌐'.repeat(151)]],
      ...[
        [0, 0],
        [90, -180],
        [-90, 180],
        [0, -181],
        [90.01, 1],
        ['0', 0],
        [null, 0],
      ].map((args) => ['reverseGeocode', args]),
      ...[
        [from, from, null],
        [from, to, 'km'],
        [to, from, 'mi'],
      ].map((args) => ['distance', args]),
    ],
  ],
  'web-search': [
    search,
    search.WEB_SEARCH_SERVICE_LIMITS,
    [
      ...['', 'hello', '🌐'.repeat(200), '🌐'.repeat(201)].map((q) => ['search', [q, null]]),
      ...[
        { count: 0 },
        { count: 21, country: 'us', searchLang: 'en', ignored: 1 },
        { count: 1, country: '', searchLang: '' },
      ].map((o) => ['search', ['news', o]]),
    ],
  ],
  'web-content': [
    content,
    content.WEB_CONTENT_SERVICE_LIMITS,
    [
      ['fetch', [{ url }, null]],
      ['extract', [{ html }, null]],
      [
        'extract',
        [
          { html, baseUrl: url },
          { format: 'markdown', mode: 'browser', includeLinks: false, settleMs: 5000, extra: 1 },
        ],
      ],
      ...[
        {},
        null,
        { url, html },
        { html },
        { url: '' },
        { url: 'file:///tmp' },
        { url: 'a'.repeat(2049) },
        { url, baseUrl: 'no' },
      ].map((s) => ['fetch', [s, null]]),
      ...[
        { url },
        { html: '' },
        { html: 'x'.repeat(2000001) },
        { html, baseUrl: 'mailto:name' },
      ].map((s) => ['extract', [s, null]]),
      ...[
        3,
        { mode: 'x' },
        { format: 'html' },
        { includeLinks: 1 },
        { settleMs: 0.5 },
        { settleMs: 5001 },
        { settleMs: 0, format: 'text', mode: 'raw' },
      ].map((o) => ['fetch', [{ url }, o]]),
    ],
  ],
}
const [pkg, limits, tests] = sets[process.argv[2]]
const rows = []
for (const [[op, args], status, key] of [
  ...tests.map((t) => [t, 200, 'fixture']),
  ...[400, 401, 402, 403, 413, 429, 500, 503, 502].map((n) => [tests[0], n, 'fixture']),
  [tests[0], 200, ''],
]) {
  const row = { op, args, status, key }
  globalThis.fetch = async (url, o) => {
    row.request = [url, o.method, o.headers.authorization, JSON.parse(o.body)]
    row.raw =
      status === 502
        ? 'bad'
        : JSON.stringify(
            status === 200
              ? pkg === geo
                ? [{ lat: 23, lng: 7 }]
                : pkg === content && op === 'extract' && !args[1]
                  ? { text: 'missing' }
                  : { results: [], content: 'example' }
              : { errorKey: 'e', error: 'failure' },
          )
    return new Response(row.raw, { status })
  }
  try {
    const provider = pkg.createProvider({
      apiKey: key,
      servicesUrl: 'https://example.test/services/',
    })
    row.value = await provider[op](...args.map((v) => (v === null ? undefined : v)))
  } catch (e) {
    row.error = [e.status, e.errorKey, e.message]
  }
  rows.push(row)
}
console.log(JSON.stringify({ limits, rows }))
