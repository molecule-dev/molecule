import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, servicesUrl, document] = process.argv.slice(2)
const {
  createProvider,
  provider: environmentProvider,
  DEFAULT_SERVICES_URL,
  PDF_SERVICE_LIMITS,
  pdfMoleculeSecretDefinitions,
} = await import(pathToFileURL(module))

process.env.MOLECULE_API_KEY = 'rust-fixture-credential'
process.env.MOLECULE_SERVICES_URL = servicesUrl
const provider = createProvider()
const explicit = (extra = {}) =>
  createProvider({ apiKey: 'rust-fixture-credential', servicesUrl, ...extra })
const pdf = Buffer.from(document, 'base64')
const rendered = await environmentProvider.render('<p>Rust PDF</p>', {
  format: 'A4',
  landscape: true,
  pageRanges: '1',
  printBackground: false,
  scale: 1.25,
})
const results = [
  rendered.data,
  (await provider.fromHTML('<p>Rust plain PDF</p>')).toString('base64'),
  (await provider.merge([pdf, pdf])).toString('base64'),
  (await provider.addWatermark(pdf, 'Rust fixture', { opacity: 0.15, fontSize: 12.5 })).toString(
    'base64',
  ),
]
const metadata = await provider.getMetadata(pdf)
const localPageCount = await provider.getPageCount(pdf)
await assert.rejects(() => provider.getMetadata(Buffer.from('rust-non-pdf')))
assert.equal(rendered.mimeType, 'application/pdf')
assert.equal(Buffer.from(rendered.data, 'base64').length, rendered.bytes)

const failures = []
for (const call of [
  () => explicit({ apiKey: '' }).fromHTML('<p>Rust no key</p>'),
  () => provider.fromHTML(''),
  () => provider.fromHTML('🚀'.repeat(PDF_SERVICE_LIMITS.maxHtmlChars / 2 + 1)),
  () => provider.fromTemplate('Rust template', {}),
  () => provider.merge([]),
  () => provider.merge(Array(PDF_SERVICE_LIMITS.maxMergeInputs + 1).fill(pdf)),
  () => provider.merge([Buffer.alloc(0)]),
  () => provider.addWatermark(pdf, '\ufeff \t'),
  () => provider.addWatermark(pdf, '🚀'.repeat(PDF_SERVICE_LIMITS.maxWatermarkTextChars / 2 + 1)),
  () => provider.fromHTML('rust-pdf-budget'),
  () => provider.fromHTML('rust-pdf-unsafe-key'),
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
      limits: PDF_SERVICE_LIMITS,
      secret: pdfMoleculeSecretDefinitions[0],
    },
    endpoints,
    results,
    metadata,
    renderedPageCount: rendered.pageCount,
    localPageCount,
    failures,
  }),
)
