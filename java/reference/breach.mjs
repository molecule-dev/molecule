import { checkPassword, sha1Split, findCountForSuffix } from '@molecule/api-breach-check'
const cases = []
for (const text of ['', 'café🔐', 'a\u0000b', 'molecule']) {
  const { prefix, suffix } = sha1Split(text)
  const input = [
    suffix + ':42',
    suffix.toLowerCase() + ': 8a',
    'unknown:1\r\n' + suffix + ':0\n' + suffix + ':1',
    suffix + ':-2',
    'garbage',
  ]
  const events = []
  const values = new Map()
  const options = {
    cache: {
      get(key) {
        events.push(['get', key])
        return values.get(key)
      },
      set(key, body, ttl) {
        events.push(['set', key, ttl])
        values.set(key, body)
      },
    },
    fetch: async (url, { headers }) => {
      events.push(['request', url, headers['User-Agent'], headers['Add-Padding'] ?? ''])
      return new Response(input[0])
    },
  }
  const results = []
  for (const padding of [true, true, false])
    results.push(await checkPassword(text, { ...options, padding }))
  cases.push({
    text,
    prefix,
    suffix,
    results,
    events,
    counts: input.map((body) => [body, findCountForSuffix(body, suffix)]),
  })
}
console.log(JSON.stringify(cases))
