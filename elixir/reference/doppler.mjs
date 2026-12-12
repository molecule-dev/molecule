import { createDopplerProvider } from '@molecule/api-secrets-doppler'
const a = 'ELIXIR_DOPPLER_FIXTURE_A'
const b = 'ELIXIR_DOPPLER_FIXTURE_B'
process.env[a] = 'local'
delete process.env[b]
const tests = [
  ['getMany', [[a, b]], 500],
  ['get', [a], 403],
  ['get', [a], 500],
  ['isAvailable', [], 200, { [a]: 'restored' }],
  ['delete', [a]],
  ['get', [a], 200, { [a]: 'first', [b]: 'ignore' }],
  ['get', [a]],
  ['get', [b], 200, {}],
  ['getMany', [[a, b]]],
  ['getMany', [[]]],
  ['set', ['a/b ~', 'test']],
  ['get', [a], 200, { [a]: 'next' }],
  ['delete', ['a/b ~']],
  ['isAvailable', []],
  ['getMany', [[a, b]], 200, { [a]: 'one', [b]: 'two' }],
  ['isAvailable', [], 403],
  ['get', [a], 500],
  ['getMany', [[a, b]], 401],
  ['get', [a], 200, { [a]: 'ok' }],
  ['set', ['.', 'test']],
  ['delete', ['..']],
  ['delete', ['']],
  ['delete', [a], 500],
  ['delete', [a]],
  ['get', [a], 200, 'invalid'],
  ['get', [a], 200, []],
  ['get', [a], 200, { [a]: 1 }],
  ['syncToEnv', [[b]], 200, { [b]: 'updated' }],
  ['get', [b]],
  ['isAvailable', [], 500],
  ['getMany', [[a, b]], 200, { [a]: 'remote', [b]: 'remote2' }],
]
const runs = []
for (const options of [
  { cacheTtl: 60000 },
  { cacheTtl: 0 },
  { cacheTtl: 0, fallbackToEnv: false },
]) {
  delete process.env[b]
  const provider = createDopplerProvider({
    token: 'fixture',
    project: 'sample project',
    config: 'dev',
    ...options,
  })
  const rows = []
  for (const [op, args, status = 200, body = {}] of tests) {
    const row = { op, args, status, raw: typeof body === 'string' ? body : JSON.stringify(body) }
    globalThis.fetch = async (url, o) => {
      row.request = [
        url,
        o.method ?? 'GET',
        o.headers.Authorization,
        o.headers['Content-Type'],
        o.body ? JSON.parse(o.body) : null,
      ]
      return new Response(row.raw, { status })
    }
    try {
      const value = await provider[op](...args)
      row.value =
        op === 'getMany'
          ? Object.fromEntries(args[0].map((k) => [k, value[k] ?? null]))
          : (value ?? null)
    } catch (e) {
      row.error = e.message
    }
    row.state = process.env[b] ?? null
    rows.push(row)
  }
  runs.push({ options, rows })
}
process.stdout.write(JSON.stringify(runs))
