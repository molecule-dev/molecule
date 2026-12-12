import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [entry, langPath, image, compressed] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(entry).href)
const cachePath = await mkdtemp(join(tmpdir(), 'rust-ocr-reference-'))
const provider = createProvider({ langPath, cachePath, gzip: compressed === 'gzip' })
try {
  const input = { data: await readFile(image), mimeType: 'image/png' }
  const result = await provider.recognize(input)
  await provider.dispose()
  assert.deepEqual(await provider.recognize(input, { language: 'eng' }), result)
  process.stdout.write(JSON.stringify(result))
} finally {
  await provider.dispose()
  await rm(cachePath, { recursive: true })
}
