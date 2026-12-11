import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, servicesUrl] = process.argv.slice(2)
const {
  createProvider,
  provider: environmentProvider,
  DEFAULT_SERVICES_URL,
  SCREENSHOT_SERVICE_LIMITS,
  screenshotsMoleculeSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MOLECULE_API_KEY = 'rust-fixture-credential'
process.env.MOLECULE_SERVICES_URL = servicesUrl
const provider = createProvider()
const explicit = (extra = {}) =>
  createProvider({ apiKey: 'rust-fixture-credential', servicesUrl, ...extra })
const input = { html: '<p>Rust screenshot</p>' }
const result = await environmentProvider.captureWithMeta(input, {
  width: 320,
  height: 240,
  format: 'jpeg',
  quality: 87,
  scale: 1.25,
  delayMs: 100,
  fullPage: false,
})
const urlBytes = (
  await provider.capture({ url: 'https://example.invalid/rust-screenshot' })
).toString('base64')

const failures = []
for (const call of [
  () => explicit({ apiKey: '' }).capture(input),
  () => provider.capture({ html: '' }),
  () => provider.capture({ html: '🚀'.repeat(SCREENSHOT_SERVICE_LIMITS.maxHtmlChars / 2 + 1) }),
  () =>
    provider.capture({
      url: `https://example.invalid/${'a'.repeat(SCREENSHOT_SERVICE_LIMITS.maxUrlChars)}`,
    }),
  ...[
    { width: 15 },
    { height: 3841 },
    { scale: 0.99 },
    { quality: 0 },
    { delayMs: 5001 },
    { fullPage: true },
  ].map((options) => () => provider.capture(input, options)),
  () => provider.capture({ html: 'rust-rate-limited' }),
  () => provider.capture({ html: 'rust-screenshot-unsafe-key' }),
]) {
  await assert.rejects(call, (error) => {
    const key = error.errorKey?.match(/^(broker|hostedServices)\.error\.[A-Za-z0-9]+$/)
      ? error.errorKey
      : null
    failures.push([error.status, key])
    return true
  })
}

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
      limits: SCREENSHOT_SERVICE_LIMITS,
      secret: screenshotsMoleculeSecretDefinitions[0],
    },
    endpoints,
    result,
    urlBytes,
    failures,
  }),
)
