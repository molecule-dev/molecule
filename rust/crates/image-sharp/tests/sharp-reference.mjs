import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [entry, input] = process.argv.slice(2)
const module = pathToFileURL(entry)
const { createProvider } = await import(module.href)
const sharp = createRequire(module)('sharp')
const photograph = await readFile(input)
const provider = createProvider()
const metadata = (result) => [result.width, result.height, result.orientation ?? 0]
const resize = await provider.getMetadata(await provider.resize(photograph, { width: 2 }))
const retaining = createProvider({ stripMetadata: false })
const thumbnail = await retaining.thumbnail(photograph, 3)
const pixels = await sharp(thumbnail).removeAlpha().raw().toBuffer()
const isRed = (x, y) => {
  const offset = (y * 3 + x) * 3
  return pixels[offset] > pixels[offset + 2]
}
process.stdout.write(
  JSON.stringify({
    input: metadata(await provider.getMetadata(photograph)),
    resize: metadata(resize),
    thumbnail: metadata(await retaining.getMetadata(thumbnail)),
    thumbnailRed: [isRed(0, 0), isRed(2, 0), isRed(0, 2), isRed(2, 2)],
  }),
)
