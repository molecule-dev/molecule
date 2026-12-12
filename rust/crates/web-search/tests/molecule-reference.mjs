import { pathToFileURL } from 'node:url'

const [module, servicesUrl] = process.argv.slice(2)
const {
  createProvider,
  provider: environmentProvider,
  DEFAULT_SERVICES_URL,
  WEB_SEARCH_SERVICE_LIMITS,
  webSearchMoleculeSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MOLECULE_API_KEY = 'rust-search-fixture'
process.env.MOLECULE_SERVICES_URL = servicesUrl
const provider = createProvider()
const explicit = (extra = {}) =>
  createProvider({ apiKey: 'rust-search-fixture', servicesUrl, ...extra })
const results = [
  await environmentProvider.search('rust-molecule-public-query', {
    count: 0,
    country: 'ee',
    searchLang: 'et',
  }),
  await provider.search('🦀'.repeat(200), { count: 21, country: '', searchLang: '' }),
]

const serializeFailure = (error) => [
  error.status,
  error.errorKey?.match(/^(broker|hostedServices)\.error\.[A-Za-z0-9]+$/) ? error.errorKey : null,
]
const failures = []
for (const call of [
  () => provider.search('🦀'.repeat(201)),
  () => explicit({ apiKey: '' }).search('rust-no-key'),
  () => provider.search('rust-budget'),
  () => provider.search('rust-not-json'),
  () => provider.search('rust-bad-key'),
  ...[401, 413, 429, 503].map((count) => () => provider.search('rust-service-key', { count })),
]) {
  failures.push(await call().then(() => null, serializeFailure))
}
const timedOut = await explicit({ timeoutMs: 150 })
  .search('rust-search-delayed')
  .then(
    () => false,
    (error) => error.name === 'TimeoutError',
  )
const endpoints = [
  'https://rust.example.test/api/v1/services',
  'http://127.0.0.1/',
  'http://[::1]/',
  'http://10.0.0.7/',
  'http://172.31.255.255/',
  'http://192.168.1.10/',
  'http://host.docker.internal/',
  'http://172.32.0.1/',
  'http://rust.example.test/',
  'http://192.168.example.test/',
  'rust.invalid',
].map((endpoint) => {
  try {
    explicit({ servicesUrl: endpoint })
    return [endpoint, true]
  } catch {
    return [endpoint, false]
  }
})

process.stdout.write(
  JSON.stringify({
    setup: {
      name: environmentProvider.name,
      base: DEFAULT_SERVICES_URL,
      limits: WEB_SEARCH_SERVICE_LIMITS,
      secret: webSearchMoleculeSecretDefinitions[0],
    },
    endpoints,
    results,
    failures,
    timedOut,
  }),
)
