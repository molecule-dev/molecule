import { bond } from '@molecule/api-bond'
import * as api from '@molecule/api-secrets'
import { createEnvProvider } from '@molecule/api-secrets-env'
import { readFile } from 'node:fs/promises'
import { strict as assert } from 'node:assert'
const logs = []
bond(
  'logger',
  Object.fromEntries(
    ['debug', 'info', 'warn'].map((level) => [level, (msg) => logs.push([level, msg])]),
  ),
)
const common = api.getAllSecretDefinitions()
const metadata = {}
for (const name of [
  'encryption-aes',
  'notifications-webhook',
  'notifications-slack',
  'activity-http',
]) {
  const mod = await import('@molecule/api-' + name)
  const key = Object.keys(mod).find((k) => k.endsWith('SecretDefinitions'))
  metadata[name] = mod[key]
  assert.ok(Array.isArray(metadata[name]))
}
const definitions = [
  { key: 'TEST_PRESENT', description: 'present', pattern: '^[0-9]+$' },
  { key: 'TEST_MISSING', description: 'missing', helpUrl: 'https://example.test' },
  { key: 'TEST_OPT', description: 'optional', required: false },
  { key: 'TEST_DEFAULT', description: 'default', default: 'local', required: false },
]
const keys = definitions.map((d) => d.key)
for (const key of keys) delete process.env[key]
process.env.TEST_PRESENT = 'env'
api.registerSecrets(definitions)
api.registerSecret(definitions[1])
const provisioner = { service: 'demo', secrets: definitions }
api.registerProvisioner(provisioner)
assert.equal(api.getProvisioner('demo'), provisioner)
assert.equal(api.getProvisionerForSecret('TEST_OPT'), provisioner)
assert.ok(api.getAllProvisioners().includes(provisioner))
const out = [
  api.hasProvider(),
  api.getSecretDefinitions([...keys, 'unknown']),
  await api.getRequired(keys[0]),
  await api.validate(definitions),
  await api.isConfigured(definitions),
]
try {
  await api.getRequired(keys[1])
} catch (e) {
  out.push(e.message)
}
const error = api.configNotConfiguredError(keys[1], 'feature')
out.push(error.message, error.errorKey, error.statusCode)
const layers = process.argv.slice(2)
const p = createEnvProvider({ layers })
api.setProvider(p)
out.push(
  api.hasProvider(),
  p.name,
  await p.isAvailable(),
  await api.getMany(keys),
  api.logConfigReport(await api.buildConfigReport(keys)),
)
const override = createEnvProvider({ layers, override: true })
api.setProvider(override)
out.push(await api.getMany(keys), await api.validate(definitions))
await api.resolveAll(keys)
out.push(process.env.TEST_PRESENT)
for (const [k, v] of [
  ['1bad', 'v'],
  ['A', 'a\0b'],
])
  try {
    await override.set(k, v)
  } catch (e) {
    out.push(e.message)
  }
await override.set('TEST_EDIT', 'héllo "x"\nline\\#\t')
out.push(await readFile(layers.at(-1), 'utf8'), await override.get('TEST_EDIT'))
await override.delete('TEST_EDIT')
out.push(await readFile(layers.at(-1), 'utf8'))
api.setProvider({
  get: async () => {
    throw new Error('offline')
  },
})
out.push(await api.buildConfigReport([keys[0]]), logs)
console.log(JSON.stringify({ common, metadata, out }))
