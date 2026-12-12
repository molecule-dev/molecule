import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [, , module, payload] = process.argv
const { createAnimationRenderHandler, createAnimationStatusHandler, createAnimationCancelHandler } =
  await import(pathToFileURL(module))
const { invalid, valid, actual } = JSON.parse(payload)
const submit = createAnimationRenderHandler({
  validate(_doc, options) {
    if (options.jobId === 'rust-denied') throw new Error('Synthetic animation rejected')
  },
})
const status = createAnimationStatusHandler()
const cancel = createAnimationCancelHandler()
const run = async (handler, request) => {
  const response = { status: 200, contentType: 'application/json', disposition: null }
  const headers = new Map()
  await handler(request, {
    setStatus(code) {
      response.status = code
    },
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value)
    },
    sendJson(body) {
      response.body = body
    },
    sendBuffer(buffer) {
      assert.equal(headers.get('content-length'), String(buffer.byteLength))
      response.body = JSON.parse(buffer)
      response.contentType = headers.get('content-type')
      response.disposition = headers.get('content-disposition')
    },
  })
  return response
}
const expected = []
for (const body of invalid) expected.push(await run(submit, { body }))
expected.push(await run(submit, { body: valid }))
const params = { id: 'rust/unsafe' }
expected.push(
  await run(status, {}),
  await run(status, { params: { id: 'rust-missing' } }),
  await run(status, { params }),
  await run(status, { params, query: { download: '1' } }),
  await run(cancel, { params }),
)
assert.deepEqual(expected, actual)
