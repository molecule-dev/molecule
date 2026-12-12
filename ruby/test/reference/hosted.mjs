const config = { apiKey: 'sample', timeoutMs: 6400, country: 'de', count: 10, searchLang: 'en' }
const results = {}
for (const id of ['geolocation-molecule', 'web-search-molecule', 'web-search-brave']) {
  const { createProvider } = await import('@molecule/api-' + id)
  const p = createProvider(config)
  const cases = []
  const geo = id === 'geolocation-molecule'
  const brave = id.endsWith('brave')
  const data = geo
    ? [{ lat: 30, lng: 80 }]
    : brave
      ? {
          query: { original: 'changed' },
          web: {
            results: [{ title: 'Title', url: 'https://example.org', description: 'Result' }, {}],
          },
        }
      : { results: [], query: 'sample' }
  const method = geo ? 'geocode' : 'search'
  async function run(args, status = 200, text = JSON.stringify(data), op = method, opts = {}) {
    const calls = []
    globalThis.fetch = async (url, options) => {
      calls.push([
        options.method ?? 'GET',
        url,
        options.headers,
        options.body ? JSON.parse(options.body) : null,
      ])
      return new Response(text, { status })
    }
    let result
    try {
      result = await createProvider({ ...config, ...opts })[op](...args)
    } catch (e) {
      result = { error: e.message, status: e.status, errorKey: e.errorKey }
    }
    cases.push({ op, args, status, text, calls, result, opts })
  }
  await run(['Café + A & B'])
  await run(['  '])
  await run(['😃'.repeat(201)])
  await run(['sample'], 200, 'invalid')
  await run(['sample'], 200, '{}', method, { apiKey: '' })
  await run(['sample'], 200, '{}', method, { servicesUrl: 'http://192.168.3.4:8000///' })
  for (const code of [401, 402, 413, 429, 500, 503])
    await run(['sample'], code, JSON.stringify({ error: 'failed', errorKey: 'error.retry' }))
  if (geo) {
    for (const pair of [
      [90, 180],
      [-91, 5],
      [0, 181],
      ['0', 3],
    ])
      await run(pair, 200, JSON.stringify(data), 'reverseGeocode')
    await run([{ lat: 40, lng: 20 }, { lat: 20, lng: 10 }, 'mi'], 200, '', 'distance')
  } else {
    await run(['sample', { count: 100, country: 'us', searchLang: 'fr', extra: 'unused' }])
    await run(['sample', { count: 0, country: '', searchLang: '' }], 200, '{}')
  }
  results[id] = { name: p.name, cases }
}
console.log(JSON.stringify({ config, results }))
