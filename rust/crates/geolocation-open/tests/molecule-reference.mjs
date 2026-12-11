import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, servicesUrl] = process.argv.slice(2)
const {
  createProvider,
  provider: environmentProvider,
  DEFAULT_SERVICES_URL,
  GEOCODING_SERVICE_LIMITS,
  geolocationMoleculeSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MOLECULE_API_KEY = 'rust-synthetic-project-key'
process.env.MOLECULE_SERVICES_URL = servicesUrl
const provider = createProvider()
const explicit = (extra = {}) =>
  createProvider({ apiKey: 'rust-synthetic-project-key', servicesUrl, ...extra })
const point = { lat: 59.437, lng: 24.7535 }
const destination = { lat: 59.3293, lng: 18.0686 }
const results = [
  await environmentProvider.geocode('Rust fixture'),
  await provider.reverseGeocode(point.lat, point.lng),
  await provider.geocode('rust-no-match'),
  await provider.geocode('🌍'.repeat(150)),
  await provider.geocode('\u0085'),
]
const distances = [
  provider.distance(point, destination),
  provider.distance(point, destination, 'mi'),
]

const failures = []
for (const call of [
  () => explicit({ apiKey: '' }).geocode('Rust fixture'),
  () => provider.geocode('\ufeff \t'),
  () => provider.geocode('🌍'.repeat(151)),
  () => provider.reverseGeocode(90.0001, 5),
  () => provider.reverseGeocode(10, Infinity),
  () => provider.geocode('rust-budget'),
  () => provider.geocode('rust-proxy'),
  () => provider.geocode('rust-invalid-key'),
]) {
  await assert.rejects(call, (error) => {
    const key = error.errorKey?.match(/^(broker|hostedServices)\.error\.[A-Za-z0-9]+$/)
      ? error.errorKey
      : null
    failures.push([error.status, key])
    return true
  })
}
const timedOut = await explicit({ timeoutMs: 150 })
  .geocode('rust-slow')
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
      limits: GEOCODING_SERVICE_LIMITS,
      secret: geolocationMoleculeSecretDefinitions[0],
    },
    endpoints,
    results,
    distances,
    failures,
    timedOut,
  }),
)
