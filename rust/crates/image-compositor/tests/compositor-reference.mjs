import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const [fixture] = process.argv.slice(2)
const entry = pathToFileURL(
  join(fixture, 'node_modules', '@molecule/api-image-compositor', 'dist/index.js'),
)
const { compositeRgba } = await import(entry)
const documents = JSON.parse(await text(process.stdin))
const results = []
for (const document of documents) {
  for (const layer of document.layers) {
    if (layer.mask) layer.mask.data = Buffer.from(layer.mask.data)
  }
  const image = await compositeRgba(document, {})
  results.push({ width: image.width, height: image.height, bytes: [...image.data] })
}
process.stdout.write(JSON.stringify(results))
