import * as api from '@molecule/api-secrets'
import { createEnvProvider } from '@molecule/api-secrets-env'
import { readFileSync, statSync } from 'node:fs'
import { bond } from '@molecule/api-bond'
const { entries, layers, escaped } = JSON.parse(readFileSync(0, 'utf8'))
const keys = entries.map((item) => item.key)
for (const key of keys) delete process.env[key]
process.env[keys[0]] = 'environment'
const env = createEnvProvider({ layers })
const overriding = createEnvProvider({ layers, override: true })
const logs = []
bond('logger', { info: (msg) => logs.push(msg), warn: (msg) => logs.push(msg) })
api.registerSecrets(entries)
api.registerProvisioner({ service: 'demo', secrets: entries })
const result = {
  common: api.COMMON_SECRETS,
  registered: api.getSecretDefinitions([...keys, 'UNDEFINED_TEST_492']),
  service: api.getProvisionerForSecret(keys[0]).service,
}
result.fromEnv = await api.get(keys[0])
api.setProvider(env)
result.many = await api.getMany(keys)
result.override = await overriding.getMany(keys)
result.validations = await api.validate(entries)
result.configured = await api.isConfigured(entries)
result.report = api.logConfigReport(await api.buildConfigReport(keys))
result.logs = logs
const error = api.configNotConfiguredError(keys[2], 'sample')
result.problem = [error.message, error.errorKey, error.statusCode]
try {
  await api.getRequired(keys[2])
} catch (e) {
  result.required = e.message
}
await api.resolveAll(keys)
result.synced = process.env[keys[1]]
await env.set(keys[2], escaped)
const file = layers.at(-1)
result.mode = statSync(file).mode & 0o777
result.serialized = readFileSync(file, 'utf8')
result.read = await createEnvProvider({ layers, override: true }).get(keys[2])
await env.delete(keys[2])
result.after = readFileSync(file, 'utf8')
result.errors = []
for (const [key, value] of [
  ['1BAD', 'value'],
  ['BAD-KEY', 'value'],
  ['BAD', 'v\0x'],
]) {
  try {
    await env.set(key, value)
  } catch (e) {
    result.errors.push(e.message)
  }
}
console.log(JSON.stringify(result))
