import { pathToFileURL } from 'node:url'

const [entry, origin] = process.argv.slice(2)
const { createClient } = await import(pathToFileURL(entry).href)
const client = createClient({
  baseURL: `${origin}/api`,
  headers: { 'x-rust-default': 'rust-default' },
})
const first = client.addRequestInterceptor((request) => ({
  ...request,
  headers: { ...request.headers, 'x-rust-order': 'first' },
}))
client.addRequestInterceptor((request) => {
  const previous = request.headers?.['x-rust-order']
  return {
    ...request,
    headers: { ...request.headers, 'x-rust-order': previous ? `${previous}-second` : 'second' },
  }
})
const responseHook = client.addResponseInterceptor((response) => ({
  ...response,
  data: { ...response.data, hook: 'rust-response' },
}))
const followed = await client.get('/start')
const manual = await client.get('/start', { redirect: 'manual' }).catch((error) => error.response)
const compressed = await client.get('/compressed')
first()
const rerun = await client.get('/start')
responseHook()
const head = await client.request('/compressed', { method: 'HEAD' })
process.stdout.write(
  JSON.stringify({
    followed: followed.data,
    manual: [manual.status, manual.headers.location],
    compressed: [compressed.data, Object.hasOwn(compressed.headers, 'content-encoding')],
    headEncoded: Object.hasOwn(head.headers, 'content-encoding'),
    rerun: rerun.data,
  }),
)
