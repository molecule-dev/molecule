import { pathToFileURL } from 'node:url'

const [entry, baseURL, reasonURL] = process.argv.slice(2)
const { fetchClient } = await import(pathToFileURL(entry).href)
const opts = { baseURL, timeout: 3000 }
const echoed = await fetchClient.post('/echo?existing=1', 'rust-request', {
  ...opts,
  params: { 'rust name': "a/b &~!'()*é" },
})
const explicit = await fetchClient.get('/echo', {
  ...opts,
  headers: { 'content-type': 'application/rust+json' },
})
const text = await fetchClient.get('/text', { ...opts, responseType: 'text' })
const document = await fetchClient.get('/json', opts)
const replacement = await fetchClient.get('/json-replacement', opts)
const empty = await fetchClient.get('/empty', opts)
const binary = await fetchClient.get('/binary', { ...opts, responseType: 'arraybuffer' })
const refusal = await fetchClient.get('/refusal', opts).catch((error) => error.response)
const reason = await fetchClient.get(reasonURL, { timeout: 3000 }).catch((error) => error.response)
const redirect = await fetchClient.get('/redirect', opts)
const manual = await fetchClient
  .get('/redirect', { ...opts, redirect: 'manual' })
  .catch((error) => error.response)
const encodings = []
for (const mode of ['gzip', 'deflate', 'raw', 'brotli', 'zstd', 'chained', 'unknown']) {
  const result = await fetchClient.get(`/encoding/${mode}`, { ...opts, responseType: 'text' })
  encodings.push([
    result.data,
    result.headers['content-encoding'],
    result.headers['content-length'],
  ])
}
const advertised = await fetchClient.get('/accepted-encodings', opts)
const ranged = await fetchClient.get('/accepted-encodings', {
  ...opts,
  headers: { range: 'bytes=0-3' },
})
process.stdout.write(
  JSON.stringify({
    echoed: echoed.data,
    explicit: explicit.data,
    text: text.data,
    document: document.data,
    replacement: replacement.data,
    empty: empty.data,
    binary: Array.from(new Uint8Array(binary.data)),
    refusal: [refusal.status, refusal.headers['x-rust-result'], refusal.data],
    statusText: [refusal.statusText, reason.statusText],
    redirect: redirect.data,
    manual: [manual.status, manual.headers.location],
    encodings,
    advertised: advertised.data,
    rangeAdvertised: ranged.data,
  }),
)
