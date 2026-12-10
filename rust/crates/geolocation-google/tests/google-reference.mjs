import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, baseUrl] = process.argv.slice(2)
assert.equal(new URL(baseUrl).hostname, '127.0.0.1')
const { createProvider } = await import(pathToFileURL(module).href)
const provider = createProvider({
  apiKey: 'rust-maps-fixture',
  baseUrl,
  language: 'en',
  region: 'de',
})
const point = { lat: 52.52, lng: 13.405 }

const forward = await provider.geocode('Rust & Berlin')
const reverse = await provider.reverseGeocode(point.lat, point.lng)
const empty = await provider.geocode('rust-unknown')
await assert.rejects(provider.geocode('rust-denied'), /REQUEST_DENIED/)
const suggestions = await provider.autocomplete('Ber', {
  location: point,
  radius: 500,
  countries: ['de', 'at'],
  language: 'de',
  limit: 1,
  sessionToken: 'rust-session',
})
const timezone = await provider.getTimezone(point.lat, point.lng)
const distance = provider.distance(point, { ...point, lng: point.lng + 1 }, 'mi')
process.stdout.write(JSON.stringify({ forward, reverse, empty, suggestions, timezone, distance }))
