import { createProvider } from '@molecule/api-ocr-tesseract'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
const langPath = process.env.MOL_TESSDATA ?? '/usr/share/tesseract-ocr/5/tessdata'
const data = await readFile(
  new URL('../../rust/crates/aws-services/tests/fixtures/rust-ocr.png', import.meta.url),
)
const input = { data, mimeType: 'image/png' }
const tmp = await mkdtemp(join(tmpdir(), 'dotnet-tesseract-'))
try {
  const results = [],
    errors = []
  await writeFile(
    join(tmp, 'eng.traineddata.gz'),
    gzipSync(await readFile(join(langPath, 'eng.traineddata'))),
  )
  for (const gzip of [false, true]) {
    const provider = createProvider({ langPath: gzip ? tmp : langPath, cachePath: tmp, gzip })
    try {
      if (!gzip)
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
      results.push(await provider.recognize(input))
      await provider.dispose()
      results.push(await provider.recognize(input, { language: 'eng' }))
    } finally {
      await provider.dispose()
    }
    await rm(join(tmp, 'eng.traineddata'), { force: true })
  }
  console.log(JSON.stringify({ data: data.toString('base64'), errors, results, langPath }))
} finally {
  await rm(tmp, { recursive: true, force: true })
}
