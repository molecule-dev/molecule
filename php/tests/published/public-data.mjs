import { createProvider as brave } from '@molecule/api-web-search-brave'
import { createProvider as mapbox } from '@molecule/api-geolocation-mapbox'
const requests = [],
  responses = []
globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  requests.push([
    url.pathname,
    Object.fromEntries(url.searchParams),
    new Headers(init?.headers).get('X-Subscription-Token'),
  ])
  const [body, status] = responses.shift()
  return new Response(body, { status })
}
const apiKey = 'fixture'
const search = brave({ apiKey, country: 'AT', searchLang: 'de' })
const web = JSON.stringify({
  query: { original: 'Vienna' },
  web: { results: [{ title: 'Wien', url: 'https://example.org', description: 'Austria' }, {}] },
})
const webResponses = [
  [web, 200],
  ['{}', 200],
  ['bad', 429],
  ['oops', 200],
]
responses.push(...webResponses)
async function failure(fn) {
  try {
    await fn()
  } catch (e) {
    return [e.message, e.status ?? null]
  }
  throw new Error('expected failure')
}
const b = {
  responses: webResponses,
  results: [
    await search.search('Wien', { count: 30 }),
    await search.search('empty', { country: 'DE', count: 0, searchLang: 'en' }),
  ],
  errors: [],
}
for (const q of ['bad', 'oops', '   ', '🦉'.repeat(201)])
  b.errors.push(await failure(() => search.search(q)))
b.requests = requests.splice(0)
const geo = mapbox({ accessToken: apiKey, language: 'de', country: 'AT' })
const feature = {
  geometry: { coordinates: [16.37, 48.21] },
  properties: {
    mapbox_id: 'abc',
    name: 'Wien',
    full_address: 'Wien, AT',
    context: {
      country: { name: 'Austria', country_code: 'at' },
      address: { address_number: '12', name: 'Street' },
      place: { name: 'Wien' },
    },
  },
  bbox: [16, 48, 17, 49],
}
const features = JSON.stringify({ features: [feature] })
const suggestions = JSON.stringify({
  suggestions: [
    { mapbox_id: 'abc', name: 'Wien', place_formatted: 'AT', full_address: 'Vienna, AT' },
  ],
})
const geoResponses = [
  [features, 200],
  [features, 200],
  [suggestions, 200],
  ['denied', 403],
]
responses.push(...geoResponses)
const from = { lat: 48.21, lng: 16.37 },
  to = { lat: 51.52, lng: -0.12 }
const opts = {
  countries: ['AT', 'DE'],
  location: from,
  limit: 12,
  sessionToken: 'abc',
  language: 'en',
}
const m = {
  responses: geoResponses,
  from,
  to,
  opts,
  results: [
    await geo.geocode('Vienna'),
    await geo.reverseGeocode(48.21, 16.37),
    await geo.autocomplete('Wie', opts),
  ],
  distance: ['km', 'mi'].map((u) => geo.distance(from, to, u)),
  error: await failure(() => geo.geocode('bad')),
  requests,
}
console.log(JSON.stringify({ b, m }))
