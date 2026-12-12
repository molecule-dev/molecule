import { checkPassword, findCountForSuffix, sha1Split } from '@molecule/api-breach-check'
const samples = ['', 'synthetic test', '🌈ça', 'a'.repeat(256)].map((input) => [
  input,
  sha1Split(input),
])
const counts = ['', '0', '-4', ' +4foo', '5.2', '++1', '900', ' +0 ', 'x'].map((raw) => [
  raw,
  findCountForSuffix('bad\r\n123:0\naBC:' + raw + '\nABC:2', 'ABC'),
])
const input = 'synthetic test'
const calls = []
const memory = new Map()
const cache = {
  get(key) {
    calls.push(['get', key])
    return memory.get(key)
  },
  set(key, body, ttl) {
    calls.push(['set', key, body, ttl])
    memory.set(key, body)
  },
}
const suffix = sha1Split(input).suffix
const fetch = async (url, { method, headers }) => {
  calls.push([method, url, headers])
  return new Response('bad\r\n' + suffix.toLowerCase() + ':21')
}
const results = []
for (const options of [
  {},
  {},
  { apiUrl: 'https://test.invalid///', padding: false, userAgent: 'custom', cacheTtlMs: 235 },
]) {
  results.push(await checkPassword(input, { fetch, cache, ...options }))
}
results.push(await checkPassword('missing', { fetch }))
let error
try {
  await checkPassword(input, {
    fetch: async () => new Response('', { status: 429, statusText: 'Too Many Requests' }),
  })
} catch (e) {
  error = e.message
}
console.log(JSON.stringify({ samples, counts, results, calls, error }))
