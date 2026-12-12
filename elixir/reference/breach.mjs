import { readFile } from 'node:fs/promises'
import { sha1Split, checkPassword, findCountForSuffix } from '@molecule/api-breach-check'
const { breach } = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/contract.json', import.meta.url)),
)
const calls = []
const memory = new Map()
const cache = {
  get: (key) => memory.get(key),
  set: (key, value, ttl) => {
    calls.push({ key, ttl })
    memory.set(key, value)
  },
}
const fetch = async (url, { headers }) => {
  calls.push({ url, headers })
  return new Response(breach[0].cases[0].body)
}
const results = []
for (const padding of [true, true, false])
  results.push(await checkPassword(breach[0].input, { cache, fetch, padding }))
let error
try {
  await checkPassword(breach[0].input, {
    fetch: async () => new Response('', { status: 503, statusText: 'Service Unavailable' }),
  })
} catch (e) {
  error = e.message
}
console.log(
  JSON.stringify({
    calls,
    results,
    error,
    rows: breach.map(({ input, cases }) => {
      const hash = sha1Split(input)
      return { ...hash, counts: cases.map(({ body }) => findCountForSuffix(body, hash.suffix)) }
    }),
  }),
)
