import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, servicesUrl] = process.argv.slice(2)
const {
  createClassifier,
  classifier: environmentClassifier,
  DEFAULT_SERVICES_URL,
  MODERATION_SERVICE_LIMITS,
  contentModerationMoleculeSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MOLECULE_API_KEY = 'rust-project-fixture'
process.env.MOLECULE_SERVICES_URL = servicesUrl
const classifier = createClassifier()
const explicit = (extra = {}) =>
  createClassifier({ apiKey: 'rust-project-fixture', servicesUrl, ...extra })
const selected = {
  categories: ['violence'],
  threshold: 0,
  context: 'rust-context-is-not-forwarded',
}
const image = Buffer.from('rust-image-fixture')
const results = [
  await environmentClassifier.check('rust-benign-text', selected),
  await classifier.checkImage(image),
  await classifier.checkImage(image, { mimeType: 'image/png', ...selected }),
]

const failures = []
for (const call of [
  () => explicit({ apiKey: '' }).check('rust-no-key'),
  () => classifier.checkImage(new Uint8Array(MODERATION_SERVICE_LIMITS.maxImageBytes + 1)),
  ...[
    'rust-over-budget',
    'rust-gateway-error',
    'rust-invalid-result',
    'rust-invalid-object',
    'rust-invalid-json',
    'rust-delayed-retry',
    'rust-unknown-key',
    'rust-redirect',
  ].map((text) => () => classifier.check(text)),
  () => explicit({ timeoutMs: 150 }).check('rust-slow'),
]) {
  await assert.rejects(call, (error) => {
    assert.doesNotMatch(error.message, /rust-private|rust-synthetic-project-token/)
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
      name: environmentClassifier.name,
      base: DEFAULT_SERVICES_URL,
      limits: MODERATION_SERVICE_LIMITS,
      secret: contentModerationMoleculeSecretDefinitions[0],
    },
    endpoints,
    results,
    failures,
  }),
)
