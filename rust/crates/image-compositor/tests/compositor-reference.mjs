import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const [fixture, mode] = process.argv.slice(2)
const entry = pathToFileURL(
  join(fixture, 'node_modules', '@molecule/api-image-compositor', 'dist/index.js'),
)
const { compositeRgba, createImageCompositeHandler } = await import(entry)
const inputs = JSON.parse(await text(process.stdin))
const results = []
if (mode === 'http') {
  const handler = createImageCompositeHandler({
    filename: 'rust-composite',
    deps: { raster: { encode: async (image) => image.data } },
  })
  const server = createServer(async (request, response) => {
    try {
      await handler(
        { body: JSON.parse(await text(request)) },
        {
          setHeader: (name, value) => response.setHeader(name, value),
          setStatus: (value) => {
            response.statusCode = value
          },
          sendBuffer: (value) => response.end(value),
          sendJson: (value) => {
            response.setHeader('Content-Type', 'application/json')
            response.end(JSON.stringify(value))
          },
        },
      )
    } catch {
      response.statusCode = 500
      response.end()
    }
  }).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = `http://127.0.0.1:${server.address().port}/image/composite`
    for (const body of inputs) {
      const response = await fetch(address, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(5_000),
      })
      const contentType = response.headers.get('content-type')
      const result = { status: response.status, contentType }
      if (response.ok) {
        result.disposition = response.headers.get('content-disposition')
        result.length = response.headers.get('content-length')
        result.bytes = [...new Uint8Array(await response.arrayBuffer())]
      } else {
        result.body = await response.json()
      }
      results.push(result)
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
} else {
  for (const document of inputs) {
    for (const layer of document.layers) {
      if (layer.mask) layer.mask.data = Buffer.from(layer.mask.data)
    }
    const image = await compositeRgba(document, {})
    results.push({ width: image.width, height: image.height, bytes: [...image.data] })
  }
}
process.stdout.write(JSON.stringify(results))
