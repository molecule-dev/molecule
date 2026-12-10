import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [entry, baseUrl] = process.argv.slice(2)
assert.equal(new URL(baseUrl).hostname, '127.0.0.1')
const { createProvider } = await import(pathToFileURL(entry))
const provider = createProvider({
  baseUrl,
  userAgent: 'rust-nominatim-fixture',
  email: 'rust-contact@example.test',
  language: 'et',
  countryCodes: ['EE', 'FI'],
  limit: 12,
  timeout: 3000,
})
const tallinn = { lat: 59.438, lng: 24.745 }
const helsinki = { lat: 60.169, lng: 24.935 }
const geocode = await provider.geocode('Rust Tallinn & Harbor')
const empty = await provider.geocode('rust-empty')
const reverse = await provider.reverseGeocode(tallinn.lat, tallinn.lng)
const missing = await provider.reverseGeocode(0, 0)
const nullError = await provider.reverseGeocode(1, 0)
const autocomplete = await provider.autocomplete('Rust addresses', {
  location: tallinn,
  radius: 3000,
  limit: 4,
  language: 'en',
  countries: ['DE'],
})
const fallback = await provider.autocomplete('Rust default', { language: '', countries: [] })
const unavailable = await provider.geocode('rust-denied').then(
  () => false,
  (error) => error.message === 'Nominatim API request failed with status 429',
)
process.stdout.write(
  JSON.stringify({
    geocode,
    empty,
    reverse,
    missing,
    nullError,
    autocomplete,
    fallback,
    unavailable,
    distance: [provider.distance(tallinn, helsinki), provider.distance(tallinn, helsinki, 'mi')],
    timezone: typeof provider.getTimezone === 'function',
  }),
)
