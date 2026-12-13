import * as secrets from '@molecule/api-secrets'
import { bond } from '@molecule/api-bond'
const common = secrets.getAllSecretDefinitions()
const defs = [
  { key: 'MOLECULE_TEST_A', pattern: '^mock-' },
  { key: 'MOLECULE_TEST_B', pattern: '^valid$' },
  { key: 'MOLECULE_TEST_C', required: false },
  { key: 'MOLECULE_TEST_D', description: 'demo', helpUrl: 'https://example.test' },
  { key: 'MOLECULE_TEST_E', default: 'sample' },
]
const keys = defs.map((d) => d.key)
for (const key of keys) delete process.env[key]
secrets.registerSecrets(defs)
const provisioner = { service: 'test', secrets: defs }
secrets.registerProvisioner(provisioner)
const values = { MOLECULE_TEST_A: 'mock-value', MOLECULE_TEST_B: 'mismatch' }
secrets.setProvider({
  get: async (k) => values[k],
  getMany: async (keys) => Object.fromEntries(keys.map((k) => [k, values[k]])),
})
const validation = await secrets.validate(defs)
const configured = await secrets.isConfigured(defs)
const report = await secrets.buildConfigReport([...keys, 'UNKNOWN'])
const logs = []
bond('logger', { info: (v) => logs.push(v), warn: (v) => logs.push(v) })
secrets.logConfigReport(report)
let missing
try {
  await secrets.getRequired(keys[3])
} catch (e) {
  missing = e.message
}
const { message, statusCode, errorKey } = secrets.configNotConfiguredError(keys[3], 'analytics')
await secrets.resolveAll(keys)
console.log(
  JSON.stringify({
    common,
    defs,
    validation,
    configured,
    report,
    logs,
    missing,
    error: { message, statusCode, errorKey },
    service: secrets.getProvisionerForSecret(keys[0]).service,
    synced: process.env.MOLECULE_TEST_A,
  }),
)
