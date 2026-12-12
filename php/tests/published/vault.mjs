import { createMoleculeSecretsProvider } from '@molecule/api-secrets-molecule'
const output = []
let clock = 0
Date.now = () => clock
const api = createMoleculeSecretsProvider({
  token: 'fixture',
  appId: 'sample',
  vaultUrl: 'https://vault.example.test',
  cacheTtl: 50,
})
const a = 'PHP_TEST_VAULT_A',
  b = 'PHP_TEST_VAULT_B'
process.env[a] = 'fallback'
delete process.env[b]
async function call(method, args, status = 200, payload = {}) {
  const entry = { method, args, status, payload, clock }
  globalThis.fetch = async (url, options) => {
    if (
      options.headers.Authorization !== 'Bearer fixture' ||
      options.headers['X-Molecule-App-Id'] !== 'sample' ||
      options.redirect !== 'error'
    )
      throw new Error('Invalid vault request')
    entry.request = {
      url,
      method: options.method ?? 'GET',
      body: options.body ? JSON.parse(options.body) : null,
    }
    return new Response(JSON.stringify(payload), { status })
  }
  try {
    const value = await api[method](...args)
    entry.result = method === 'getMany' ? args[0].map((key) => value[key] ?? null) : (value ?? null)
  } catch (e) {
    entry.error = e.message
  }
  entry.environment = process.env[b] ?? null
  output.push(entry)
}
await call('getMany', [[]])
await call('getMany', [[a, b]], 200, { [a]: 'first' })
await call('get', [a])
await call('get', [b])
clock = 50
await call('get', [a], 503)
await call('get', [a], 403, { error: 'internal' })
await call('getMany', [[a, b]], 503)
await call('isAvailable', [], 401)
await call('get', [a], 500)
await call('get', [a], 200, { [a]: 'second' })
await call('get', [a])
await call('set', ['path/a b', 'demo'])
await call('get', [a], 200, { [a]: 23 })
await call('get', [a], 200, [])
await call('delete', ['test'])
await call('delete', ['..'])
await call('set', ['.', 'value'])
await call('isAvailable', [])
await call('syncToEnv', [[b]], 200, { [b]: 'synced' })
await call('getMany', [[a, b]], 200, { [a]: 'ok', [b]: 'db' })
console.log(JSON.stringify(output))
