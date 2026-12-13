import { text as readStdin } from 'node:stream/consumers'
const input = JSON.parse((await readStdin(process.stdin)) || '{}')

async function capture(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    return { ok: false, message: err?.message ?? String(err) }
  }
}

if (input.mode === 'document-text-pdfjs') {
  const mod = await import('@molecule/api-document-text-pdfjs')
  const { PDFDocument, StandardFonts } = await import('pdf-lib')

  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.setTitle('Sample Spec')
  doc.setAuthor('Molecule')
  const p1 = doc.addPage([500, 400])
  p1.drawText('Hello Page One', { x: 50, y: 350, size: 14, font })
  const p2 = doc.addPage([500, 400])
  p2.drawText('Second Page Content', { x: 50, y: 350, size: 14, font })
  const pdfBytes = Buffer.from(await doc.save())

  const p = mod.createProvider({ maxTextChars: 1000 })
  const full = await p.extract({ data: pdfBytes })
  const onePage = await p.extract({ data: pdfBytes }, { maxPages: 1 })
  const noPages = await p.extract({ data: pdfBytes }, { includePages: false })

  const emptyErr = await capture(() => p.extract({ data: new Uint8Array(0) }))
  const emptyPwErr = await capture(() => p.extract({ data: pdfBytes, password: '' }))
  const longPwErr = await capture(() => p.extract({ data: pdfBytes, password: 'a'.repeat(257) }))
  const badMaxPagesErr = await capture(() => p.extract({ data: pdfBytes }, { maxPages: 0 }))

  console.log(
    JSON.stringify({
      limits: mod.DOCUMENT_TEXT_LIMITS,
      pdfB64: pdfBytes.toString('base64'),
      full,
      onePage,
      noPages,
      errors: { emptyErr, emptyPwErr, longPwErr, badMaxPagesErr },
    }),
  )
} else if (input.mode === 'pdf-pdfkit') {
  const mod = await import('@molecule/api-pdf-pdfkit')
  const p = mod.createProvider()
  const pdf1 = await p.fromHTML('<h1>Invoice</h1><p>Total due: $99</p>', { format: 'Letter' })
  const pdf2 = await p.fromTemplate('<p>Hello {{user.name}}</p>', { user: { name: 'Alice' } })
  const merged = await p.merge([pdf1, pdf2])
  const watermarked = await p.addWatermark(pdf1, 'DRAFT', { fontSize: 36, rotation: -30 })
  const countMerged = await p.getPageCount(merged)
  const meta1 = await p.getMetadata(pdf1)

  console.log(
    JSON.stringify({
      isPdf1: pdf1.subarray(0, 5).toString('latin1') === '%PDF-',
      isPdf2: pdf2.subarray(0, 5).toString('latin1') === '%PDF-',
      count1: await p.getPageCount(pdf1),
      countMerged,
      watermarkedCount: await p.getPageCount(watermarked),
      meta1PageCount: meta1.pageCount,
      pdf1B64: pdf1.toString('base64'),
      pdf2B64: pdf2.toString('base64'),
    }),
  )
} else if (input.mode === 'pdf-puppeteer') {
  const mod = await import('@molecule/api-pdf-puppeteer')
  const { PDFDocument } = await import('pdf-lib')

  const doc = await PDFDocument.create()
  doc.setTitle('Puppeteer Doc')
  doc.addPage([595, 842])
  const pdf1 = Buffer.from(await doc.save())

  const p = mod.createProvider()
  const merged = await p.merge([pdf1, pdf1])
  const watermarked = await p.addWatermark(pdf1, 'SAMPLE')
  const pageCount = await p.getPageCount(merged)
  const meta = await p.getMetadata(pdf1)

  console.log(
    JSON.stringify({
      pdf1B64: pdf1.toString('base64'),
      pageCount,
      watermarkedPages: await p.getPageCount(watermarked),
      metaTitle: meta.title,
      metaPageCount: meta.pageCount,
    }),
  )
} else if (input.mode === 'screenshots-puppeteer') {
  const mod = await import('@molecule/api-screenshots-puppeteer')
  const { Jimp } = await import('jimp')

  const img = new Jimp({ width: 32, height: 24, color: 0xff0000ff })
  const pngBytes = await img.getBuffer('image/png')
  const jpgBytes = await img.getBuffer('image/jpeg')

  const p = mod.createProvider()
  const bothErr = await capture(() => p.capture({ url: 'https://example.com', html: '<p>x</p>' }))
  const neitherErr = await capture(() => p.capture({}))
  const badUrlErr = await capture(() => p.capture({ url: 'ftp://example.com' }))
  const emptyHtmlErr = await capture(() => p.capture({ html: '' }))
  const badWidthErr = await capture(() => p.capture({ html: '<p>x</p>' }, { width: 8 }))
  const badScaleErr = await capture(() => p.capture({ html: '<p>x</p>' }, { scale: 4 }))
  const badFormatErr = await capture(() => p.capture({ html: '<p>x</p>' }, { format: 'webp' }))
  const badQualityErr = await capture(() => p.capture({ html: '<p>x</p>' }, { quality: 101 }))
  const badDelayErr = await capture(() => p.capture({ html: '<p>x</p>' }, { delayMs: 6000 }))
  const tooManyPixelsErr = await capture(() =>
    p.capture({ html: '<p>x</p>' }, { width: 3840, height: 3840, scale: 3 }),
  )

  console.log(
    JSON.stringify({
      limits: mod.SCREENSHOT_LIMITS,
      pngB64: pngBytes.toString('base64'),
      jpgB64: jpgBytes.toString('base64'),
      pngDims: mod.imageDimensions(pngBytes),
      jpgDims: mod.imageDimensions(jpgBytes),
      badDims: mod.imageDimensions(Buffer.from('not-an-image')) ?? null,
      errors: {
        bothErr,
        neitherErr,
        badUrlErr,
        emptyHtmlErr,
        badWidthErr,
        badScaleErr,
        badFormatErr,
        badQualityErr,
        badDelayErr,
        tooManyPixelsErr,
      },
    }),
  )
} else if (input.mode === 'image-jimp') {
  const mod = await import('@molecule/api-image-jimp')
  const { Jimp } = await import('jimp')

  const img = new Jimp({ width: 40, height: 20, color: 0x336699ff })
  const pngBytes = await img.getBuffer('image/png')

  const p = mod.createProvider()
  const meta = await p.getMetadata(pngBytes)
  const resized = await p.getMetadata(await p.resize(pngBytes, { width: 20, height: 10 }))
  const cropped = await p.getMetadata(
    await p.crop(pngBytes, { left: 5, top: 2, width: 12, height: 8 }),
  )
  const thumb = await p.getMetadata(await p.thumbnail(pngBytes, 16))
  const jpeg = await p.getMetadata(await p.convert(pngBytes, 'jpeg', 75))
  const rotated = await p.getMetadata(await p.rotate(pngBytes, { angle: 90 }))
  const flipped = await p.getMetadata(await p.flip(pngBytes))
  const flopped = await p.getMetadata(await p.flop(pngBytes))

  const webpOutErr = await capture(() => p.convert(pngBytes, 'webp'))
  const avifOutErr = await capture(() => p.optimize(pngBytes, { format: 'avif' }))
  const fakeWebp = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.alloc(8),
  ])
  const webpInErr = await capture(() => p.getMetadata(fakeWebp))
  const fakeAvif = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif'), Buffer.alloc(8)])
  const avifInErr = await capture(() => p.getMetadata(fakeAvif))

  console.log(
    JSON.stringify({
      supportedFormats: mod.getSupportedFormats(),
      pngB64: pngBytes.toString('base64'),
      meta,
      resized,
      cropped,
      thumb,
      jpeg,
      rotated,
      flipped,
      flopped,
      errors: { webpOutErr, avifOutErr, webpInErr, avifInErr },
    }),
  )
} else if (input.mode === 'image-sharp') {
  const mod = await import('@molecule/api-image-sharp')
  const sharp = (await import('sharp')).default

  const pngBytes = await sharp({
    create: { width: 40, height: 20, channels: 4, background: { r: 50, g: 100, b: 150, alpha: 1 } },
  })
    .png()
    .toBuffer()

  const p = mod.createProvider()
  const meta = await p.getMetadata(pngBytes)
  const resized = await p.getMetadata(await p.resize(pngBytes, { width: 20, height: 10 }))
  const cropped = await p.getMetadata(
    await p.crop(pngBytes, { left: 4, top: 2, width: 12, height: 8 }),
  )
  const thumb = await p.getMetadata(await p.thumbnail(pngBytes, 16))
  const webp = await p.getMetadata(await p.convert(pngBytes, 'webp', 75))
  const jpeg = await p.getMetadata(await p.optimize(pngBytes, { format: 'jpeg', quality: 70 }))
  const rotated = await p.getMetadata(await p.rotate(pngBytes, { angle: 90 }))
  const flipped = await p.getMetadata(await p.flip(pngBytes))
  const flopped = await p.getMetadata(await p.flop(pngBytes))

  console.log(
    JSON.stringify({
      pngB64: pngBytes.toString('base64'),
      meta,
      resized,
      cropped,
      thumb,
      webp,
      jpeg,
      rotated,
      flipped,
      flopped,
    }),
  )
}
