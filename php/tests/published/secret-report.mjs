import * as secrets from '@molecule/api-secrets'
import { bond } from '@molecule/api-bond'
import { createDopplerProvider } from '@molecule/api-secrets-doppler'
const logs = []
bond('logger', {
  info: (msg) => logs.push(msg),
  warn: (msg) => logs.push(msg),
  debug: () => {},
  error: () => {},
})
const defs = [
  { key: 'TEST_1', pattern: '^[0-9]+$' },
  { key: 'TEST_2', required: false },
  { key: 'TEST_3', description: 'demo', helpUrl: 'https://example.test' },
  { key: 'TEST_4', default: 'default' },
  { key: 'TEST_5', pattern: '^ok$' },
]
const keys = defs.map((d) => d.key)
const provider = {
  get: async (k) => (k === keys[0] ? '0' : k === keys[4] ? 'invalid' : undefined),
  getMany: async (keys) =>
    Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await provider.get(k)]))),
}
const config = [
  secrets.hasProvider(),
  secrets.getProvider(),
  secrets.getSecretDefinitions([...Object.keys(secrets.COMMON_SECRETS), 'unknown']),
]
secrets.registerSecrets(defs)
secrets.registerProvisioner({ service: 'fixture', secrets: defs })
secrets.setProvider(provider)
config.push(
  secrets.getSecretDefinitions(keys),
  secrets.getProvisionerForSecret(keys[1]).service,
  secrets.getAllProvisioners().length,
  secrets.hasProvider(),
  secrets.getProvider() === provider,
  await secrets.getRequired(keys[0]),
  await secrets.validate(defs),
  await secrets.isConfigured(defs),
)
try {
  await secrets.getRequired(keys[1])
} catch (e) {
  config.push(e.message)
}
const report = await secrets.buildConfigReport(keys)
config.push(secrets.logConfigReport(report), logs)
const err = secrets.configNotConfiguredError(keys[2], 'sample')
config.push([err.message, err.statusCode, err.errorKey])
await secrets.resolveAll(keys)
config.push(process.env[keys[0]])
const requests = []
const replies = [
  { sample: 'first' },
  {},
  { sample: 'second' },
  {},
  403,
  500,
  { sample: 'restored' },
  { sample: 42 },
]
globalThis.fetch = async (url, options) => {
  const reply = replies.shift()
  requests.push([url, options.method ?? 'GET', options.body ? JSON.parse(options.body) : null])
  return typeof reply === 'number' ? new Response(null, { status: reply }) : Response.json(reply)
}
const d = createDopplerProvider({
  token: 'fixture',
  project: 'sample',
  config: 'dev',
  fallbackToEnv: false,
})
const doppler = [await d.get('sample'), await d.get('sample')]
await d.set('sample', 'second')
doppler.push(await d.get('sample'))
await d.delete('sample')
doppler.push(await d.isAvailable())
try {
  await d.get('sample')
} catch (e) {
  doppler.push(e.message)
}
doppler.push(await d.isAvailable(), await d.get('sample'), await d.isAvailable(), requests)
process.stdout.write(JSON.stringify({ config, doppler }))
