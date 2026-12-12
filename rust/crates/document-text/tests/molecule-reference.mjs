import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, servicesUrl] = process.argv.slice(2)
const {
  createProvider,
  provider: environmentProvider,
  DEFAULT_SERVICES_URL,
  DOCUMENT_TEXT_SERVICE_LIMITS,
  documentTextMoleculeSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MOLECULE_API_KEY = 'rust-document-fixture'
process.env.MOLECULE_SERVICES_URL = servicesUrl
const provider = createProvider()
const explicit = (extra = {}) =>
  createProvider({ apiKey: 'rust-document-fixture', servicesUrl, ...extra })
const input = (data, password) => ({ data: Buffer.from(data), password })
const protectedDocument = input('%PDF-rust-synthetic', 'rust-fixture-password')
const results = [
  await environmentProvider.extract(input('%PDF-rust-plain')),
  await provider.extract(protectedDocument, { maxPages: 1, includePages: true }),
  await provider.extract(protectedDocument, { includePages: false }),
]

const failures = []
for (const call of [
  () => explicit({ apiKey: '' }).extract(input('%PDF-rust-plain')),
  () => provider.extract(input('')),
  () => provider.extract({ data: new Uint8Array(DOCUMENT_TEXT_SERVICE_LIMITS.maxPdfBytes + 1) }),
  () => provider.extract(input('%PDF-rust-plain', '')),
  () => provider.extract(input('%PDF-rust-plain', '🚀'.repeat(129))),
  ...[
    'rust-403',
    'rust-retry',
    'rust-unknown-key',
    'rust-no-json',
    'rust-bad-result',
    'rust-big-error',
    'rust-big-success',
    'rust-redirect',
  ].map((data) => () => provider.extract(input(data))),
  () => explicit({ timeoutMs: 150 }).extract(input('rust-slow')),
]) {
  await assert.rejects(call, (error) => {
    assert.doesNotMatch(error.message, /rust-private-fixture-message/)
    failures.push([error.status, error.errorKey ?? null, error.retryAfterSeconds ?? null])
    return true
  })
}

const endpoints = [
  'https://rust.example.test/api/v1/services',
  'http://127.0.0.1/',
  'http://[::1]/',
  'http://10.0.0.7/',
  'http://host.docker.internal/',
  'http://172.32.0.1/',
  'http://rust.example.test/',
  'https://rust.example.test/?rust-query=1',
  'https://rust.example.test/#rust-fragment',
  'https://rust-user@rust.example.test/',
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
      limits: DOCUMENT_TEXT_SERVICE_LIMITS,
      secret: documentTextMoleculeSecretDefinitions[0],
    },
    endpoints,
    results,
    failures,
  }),
)
