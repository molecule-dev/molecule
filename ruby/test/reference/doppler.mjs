import { createDopplerProvider } from '@molecule/api-secrets-doppler'
const a = 'RUBY_TEST_SAMPLE_A',
  b = 'RUBY_TEST_SAMPLE_B'
process.env[a] = 'local'
process.env[b] = 'alternate'
const config = { token: 'sample', project: 'a b', config: 'dev+local' }
const results = []
for (const options of [
  {},
  { cacheTtl: 0 },
  { cacheTtl: 0, fallbackToEnv: false },
  { token: '' },
  { token: '', fallbackToEnv: false },
]) {
  const vault = createDopplerProvider({ ...config, ...options })
  const cases = []
  const run = async (method, args, status = 200, body = JSON.stringify({ [a]: 'value' })) => {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push([
        url,
        init.method ?? 'GET',
        init.headers,
        init.redirect,
        init.body ? JSON.parse(init.body) : null,
      ])
      return new Response(body, { status })
    }
    let result
    try {
      result = await vault[method](...args)
    } catch (e) {
      result = { error: e.message }
    }
    cases.push({ method, args, status, body, calls, result: result ?? null })
  }
  await run('getMany', [[]])
  await run('getMany', [[a, b]])
  await run('get', [a], 500)
  await run('get', [b], 500)
  await run('getMany', [[a, b]], 200, 'invalid')
  await run('set', ['a+b /c', 'one'])
  await run('get', [a], 200, JSON.stringify({ [a]: 'updated' }))
  await run('delete', ['a+b /c'])
  await run('get', [a], 200, JSON.stringify({ [a]: 123 }))
  await run('get', [a], 200, '[]')
  await run('get', [a])
  await run('get', ['DENIED'], 403)
  await run('get', [a], 503)
  await run('isAvailable', [], 401)
  await run('getMany', [[a, b]], 500)
  await run('isAvailable', [])
  await run('get', [a], 503)
  await run('delete', ['..'])
  await run('set', ['.', 'sample'])
  await run('set', ['key', 'sample'], 429)
  await run('isAvailable', [], 403)
  await run('get', [a], 500)
  await run('isAvailable', [])
  await run('getMany', [[a, b]])
  results.push({ options, cases })
}
console.log(JSON.stringify({ config, results }))
