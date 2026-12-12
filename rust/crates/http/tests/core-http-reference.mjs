import { pathToFileURL } from 'node:url'

const [entry, baseURL] = process.argv.slice(2)
const { get, hasClient, request } = await import(pathToFileURL(entry).href)
const options = { baseURL, timeout: 3000 }
const encodings = []
for (const mode of ['gzip', 'deflate', 'brotli', 'zstd', 'chained']) {
  const reply = await get(`/encoding/${mode}`, { ...options, responseType: 'text' })
  encodings.push([reply.data, reply.headers['content-encoding'], reply.headers['content-length']])
}
const error = await get('/refusal', options).catch((error) => error.response)
const echo = await get('/encoding-header', options)
const ranged = await get('/encoding-header', { ...options, headers: { Range: 'bytes=0-9' } })
const normalized = await request('/method', { ...options, method: 'pOsT', body: 'rust-method' })
const refusals = []
for (const method of ['CONNECT', 'tRaCe', 'TRACK']) {
  refusals.push(
    await request('/method', { ...options, method }).then(
      () => false,
      (error) => error instanceof TypeError && error.response === undefined,
    ),
  )
}
refusals.push(
  await request('/method', { ...options, method: 'gEt', body: '' }).then(
    () => false,
    (error) => error instanceof TypeError && error.response === undefined,
  ),
)
process.stdout.write(
  JSON.stringify({
    bonded: hasClient(),
    encodings,
    refusal: [error.status, error.statusText, error.data, error.headers['content-encoding']],
    advertised: echo.data,
    rangeAdvertised: ranged.data,
    normalized: normalized.data,
    refusals,
  }),
)
