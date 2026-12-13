import { createProvider } from '@molecule/api-ocr-tesseract'
import { PNG } from 'pngjs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const langPath = process.env.MOL_TESSDATA ?? '/usr/share/tesseract-ocr/5/tessdata'
const data = await readFile(
  new URL('../../rust/crates/aws-services/tests/fixtures/rust-ocr.png', import.meta.url),
)

// Build 24-bit BMP from the shared PNG fixture
const src = PNG.sync.read(data)
const rowStride = Math.ceil((src.width * 3) / 4) * 4
const imgSize = rowStride * src.height
const bmpData = Buffer.alloc(54 + imgSize)
bmpData.write('BM', 0, 'ascii')
bmpData.writeUInt32LE(bmpData.length, 2)
bmpData.writeUInt32LE(54, 10)
bmpData.writeUInt32LE(40, 14)
bmpData.writeInt32LE(src.width, 18)
bmpData.writeInt32LE(src.height, 22)
bmpData.writeUInt16LE(1, 26)
bmpData.writeUInt16LE(24, 28)
bmpData.writeUInt32LE(imgSize, 34)
for (let y = 0; y < src.height; y++) {
  const dstRow = 54 + (src.height - 1 - y) * rowStride
  for (let x = 0; x < src.width; x++) {
    const si = (y * src.width + x) * 4
    const di = dstRow + x * 3
    bmpData[di] = src.data[si + 2]
    bmpData[di + 1] = src.data[si + 1]
    bmpData[di + 2] = src.data[si]
  }
}

// Blank white PNG (100x40)
const blankPng = new PNG({ width: 100, height: 40 })
blankPng.data.fill(255)
const blankData = PNG.sync.write(blankPng)

// Multi-paragraph PNG (2 copies of src separated by vertical white gap)
const gap = 80
const multiPng = new PNG({ width: src.width, height: src.height * 2 + gap })
multiPng.data.fill(255)
PNG.bitblt(src, multiPng, 0, 0, src.width, src.height, 0, 0)
PNG.bitblt(src, multiPng, 0, 0, src.width, src.height, 0, src.height + gap)
const multiData = PNG.sync.write(multiPng)

const input = { data, mimeType: 'image/png' }
const tmp = await mkdtemp(join(tmpdir(), 'dotnet-tesseract-'))
try {
  const results = [],
    errors = []
  let providerName = null
  let bmpResult = null
  let blankResult = null
  let multiResult = null
  await writeFile(
    join(tmp, 'eng.traineddata.gz'),
    gzipSync(await readFile(join(langPath, 'eng.traineddata'))),
  )
  for (const gzip of [false, true]) {
    const provider = createProvider({ langPath: gzip ? tmp : langPath, cachePath: tmp, gzip })
    try {
      if (!gzip) {
        providerName = provider.name
        for (const language of [
          '',
          '.',
          '..',
          '../eng',
          'eng/chi',
          'eng\\spa',
          'eng+',
          '+eng',
          '-eng',
          'eng++fra',
          'eng --foo',
          'eng\n',
          '🚀',
        ]) {
          try {
            await provider.recognize(input, { language })
          } catch (e) {
            errors.push({ language, error: e.message })
          }
        }
        bmpResult = await provider.recognize({ data: bmpData, mimeType: 'image/bmp' })
        blankResult = await provider.recognize({ data: blankData, mimeType: 'image/png' })
        multiResult = await provider.recognize({ data: multiData, mimeType: 'image/png' })
      }
      results.push(await provider.recognize(input))
      await provider.dispose()
      results.push(await provider.recognize(input, { language: 'eng' }))
    } finally {
      await provider.dispose()
    }
    await rm(join(tmp, 'eng.traineddata'), { force: true })
  }
  console.log(
    JSON.stringify({
      data: data.toString('base64'),
      bmpData: bmpData.toString('base64'),
      blankData: blankData.toString('base64'),
      multiData: multiData.toString('base64'),
      providerName,
      bmpResult,
      blankResult,
      multiResult,
      errors,
      results,
      langPath,
    }),
  )
} finally {
  await rm(tmp, { recursive: true, force: true })
}
