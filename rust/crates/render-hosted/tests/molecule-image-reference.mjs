import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, servicesUrl, image] = process.argv.slice(2)
const {
  createProvider,
  provider: environmentProvider,
  DEFAULT_SERVICES_URL,
  IMAGE_SERVICE_LIMITS,
  imageMoleculeSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MOLECULE_API_KEY = 'rust-fixture-credential'
process.env.MOLECULE_SERVICES_URL = servicesUrl
const provider = createProvider()
const explicit = (extra = {}) =>
  createProvider({ apiKey: 'rust-fixture-credential', servicesUrl, ...extra })
const input = Buffer.from(image, 'base64')
const resize = { width: 12, withoutEnlargement: true }
const crop = { left: 0, top: 0, width: 1, height: 1 }
const pipeline = await environmentProvider.transform(input, [
  { op: 'resize', ...resize },
  { op: 'crop', ...crop },
  { op: 'optimize', quality: 80, stripMetadata: true },
])
const results = [
  await provider.resize(input, resize),
  await provider.crop(input, crop),
  await provider.convert(input, 'png', 90),
  await provider.thumbnail(input, 1),
  await provider.optimize(input),
  await provider.rotate(input, { angle: 90.5 }),
  await provider.flip(input),
  await provider.flop(input),
].map((result) => result.toString('base64'))

const failures = []
for (const call of [
  () => explicit({ apiKey: '' }).flip(input),
  () => provider.flip(Buffer.alloc(0)),
  () => provider.transform(Buffer.alloc(IMAGE_SERVICE_LIMITS.maxImageBytes + 1), []),
  () => provider.transform(input, []),
  () => provider.transform(input, Array(IMAGE_SERVICE_LIMITS.maxOps + 1).fill({ op: 'flip' })),
  () => provider.getMetadata(input),
  () => provider.thumbnail(input, 332),
  () => provider.thumbnail(input, 333),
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
      limits: IMAGE_SERVICE_LIMITS,
      secret: imageMoleculeSecretDefinitions[0],
    },
    endpoints,
    pipeline,
    results,
    failures,
  }),
)
