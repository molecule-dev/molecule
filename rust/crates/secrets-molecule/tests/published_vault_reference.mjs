import { pathToFileURL } from 'node:url'

const endpoint = new URL(process.argv[2])
if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1') {
  throw new Error('Expected an isolated loopback fixture')
}
const { createMoleculeSecretsProvider, secretsMoleculeSecretDefinitions } = await import(
  pathToFileURL(process.env.MOLECULE_TEST_PUBLISHED_VAULT_MODULE)
)
const vault = createMoleculeSecretsProvider({
  token: 'rust-vault-fixture',
  appId: 'rust-vault-app',
  vaultUrl: endpoint.href,
})

async function mode(value) {
  const response = await fetch(new URL(`/fixture/mode/${value}`, endpoint), { method: 'POST' })
  if (!response.ok) throw new Error('Could not change loopback fixture mode')
}

async function denied(key) {
  try {
    await vault.get(key)
    return false
  } catch (error) {
    return error instanceof Error && /403/.test(error.message)
  }
}

const first = (await vault.get('RUST_FIRST')) === 'fixture first'
const cached = (await vault.get('RUST_FIRST')) === 'fixture first'
const batch = await vault.getMany(['RUST_FIRST', 'RUST_MISSING'])
const scoped =
  Object.keys(batch).sort().join(',') === 'RUST_FIRST,RUST_MISSING' &&
  batch.RUST_FIRST === 'fixture first' &&
  batch.RUST_MISSING === undefined
const other = (await vault.get('RUST_OTHER')) === 'fixture other'
await mode(1)
const mixed = await vault.getMany(['RUST_FIRST', 'RUST_MISSING', 'RUST_NEW'])
const stale =
  mixed.RUST_FIRST === 'fixture first' &&
  mixed.RUST_MISSING === undefined &&
  mixed.RUST_NEW === 'fallback fixture'
const unavailable = !(await vault.isAvailable())
await mode(2)
const refused = await denied('RUST_NEW')
await mode(1)
const stillRefused = await denied('RUST_FIRST')
await mode(0)
const recovered = await vault.isAvailable()
const reread = (await vault.get('RUST_FIRST')) === 'fixture first'
await vault.set('RUST_FIRST', 'fixture replacement')
const wrote = (await vault.get('RUST_FIRST')) === 'fixture replacement'
await vault.delete('RUST_FIRST')
const removed = (await vault.get('RUST_FIRST')) === undefined
await vault.syncToEnv(['RUST_OTHER'])
const scopedEnvironment = process.env.RUST_OTHER === 'fixture other'
delete process.env.RUST_OTHER
const strict = createMoleculeSecretsProvider({
  token: 'rust-vault-fixture',
  appId: 'rust-vault-app',
  vaultUrl: endpoint.href,
  cacheTtl: 0,
  staleWhileError: false,
})
await strict.get('RUST_OTHER')
await mode(1)
process.env.RUST_OTHER = 'fallback fixture'
const expiredFallback = (await strict.get('RUST_OTHER')) === 'fallback fixture'
delete process.env.RUST_OTHER
const definitions =
  secretsMoleculeSecretDefinitions.length === 3 &&
  secretsMoleculeSecretDefinitions[0].key === 'MOLECULE_VAULT_TOKEN' &&
  secretsMoleculeSecretDefinitions[0].required &&
  secretsMoleculeSecretDefinitions[1].key === 'MOLECULE_APP_ID' &&
  secretsMoleculeSecretDefinitions[1].required &&
  secretsMoleculeSecretDefinitions[2].key === 'MOLECULE_VAULT_URL' &&
  !secretsMoleculeSecretDefinitions[2].required &&
  secretsMoleculeSecretDefinitions[2].default === 'https://api.molecule.dev/v1/vault'
const checks = {
  first,
  cached,
  scoped,
  other,
  stale,
  unavailable,
  refused,
  stillRefused,
  recovered,
  reread,
  wrote,
  removed,
  scopedEnvironment,
  expiredFallback,
  definitions,
}
process.stdout.write(`\nRUST_VAULT_CONTRACT:${JSON.stringify(checks)}\n`)
