import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Jimp } from 'jimp'
import {
  SUPPORTED_FORMATS,
  createProvider as createJimp,
  getSupportedFormats,
} from '@molecule/api-image-jimp'
import { createProvider as createSharp } from '@molecule/api-image-sharp'
import {
  assertSafePathComponent,
  assertSegmentIndex,
  createProvider as createHls,
  generateMasterPlaylist,
  generateMediaPlaylist,
  resolveWithinBase,
} from '@molecule/api-media-streaming-hls'
import { createProvider as createPdfKit } from '@molecule/api-pdf-pdfkit'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

async function makeTestPng(width = 16, height = 8, rgba = 0xff204080) {
  const img = new Jimp({ width, height, color: rgba })
  return img.getBuffer('image/png')
}

if (kind === 'image-jimp') {
  const jimp = createJimp({ defaultJpegQuality: 85 })
  const png = await makeTestPng(16, 8, 0xff204080)
  const meta = await jimp.getMetadata(png)
  const resized = await jimp.resize(png, { width: 8, height: 4 })
  const resizedMeta = await jimp.getMetadata(resized)
  const cropped = await jimp.crop(png, { left: 2, top: 1, width: 6, height: 4 })
  const croppedMeta = await jimp.getMetadata(cropped)
  const thumb = await jimp.thumbnail(png, 6)
  const thumbMeta = await jimp.getMetadata(thumb)
  const rotated = await jimp.rotate(png, { angle: 90 })
  const rotatedMeta = await jimp.getMetadata(rotated)
  const flipped = await jimp.flip(png)
  const flopped = await jimp.flop(png)
  const jpeg = await jimp.convert(png, 'jpeg', 85)
  const jpegMeta = await jimp.getMetadata(jpeg)
  const tiff = await jimp.convert(png, 'tiff')
  const tiffMeta = await jimp.getMetadata(tiff)
  const opt = await jimp.optimize(png, { format: 'png', quality: 75 })
  const optMeta = await jimp.getMetadata(opt)

  const errs = {}
  try {
    await jimp.convert(png, 'webp')
  } catch (e) {
    errs.outWebp = e.message
  }
  try {
    await jimp.optimize(png, { format: 'avif' })
  } catch (e) {
    errs.outAvif = e.message
  }
  try {
    await jimp.getMetadata(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 '))
  } catch (e) {
    errs.inWebp = e.message
  }
  try {
    await jimp.getMetadata(Buffer.from('\x00\x00\x00\x14ftypavif\x00\x00\x00\x00'))
  } catch (e) {
    errs.inAvif = e.message
  }

  const pickDims = (m) => ({
    width: m.width,
    height: m.height,
    format: m.format,
    hasAlpha: m.hasAlpha,
  })

  console.log(
    JSON.stringify(
      normalize({
        pngB64: png.toString('base64'),
        supportedFormats: SUPPORTED_FORMATS,
        getSupportedFormats: getSupportedFormats(),
        meta: pickDims(meta),
        resizedMeta: pickDims(resizedMeta),
        croppedMeta: pickDims(croppedMeta),
        thumbMeta: pickDims(thumbMeta),
        rotatedMeta: pickDims(rotatedMeta),
        flippedDims: pickDims(await jimp.getMetadata(flipped)),
        floppedDims: pickDims(await jimp.getMetadata(flopped)),
        jpegMeta: pickDims(jpegMeta),
        tiffMeta: pickDims(tiffMeta),
        optMeta: pickDims(optMeta),
        errs,
      }),
    ),
  )
} else if (kind === 'image-sharp') {
  const sharpProvider = createSharp({ defaultJpegQuality: 82, defaultWebpQuality: 78 })
  const png = await makeTestPng(20, 10, 0x306090cc)
  const meta = await sharpProvider.getMetadata(png)
  const cover = await sharpProvider.resize(png, { width: 8, height: 8, fit: 'cover' })
  const inside = await sharpProvider.resize(png, { width: 10, height: 10, fit: 'inside' })
  const noEnlarge = await sharpProvider.resize(png, {
    width: 100,
    height: 50,
    withoutEnlargement: true,
  })
  const cropped = await sharpProvider.crop(png, { left: 2, top: 2, width: 6, height: 4 })
  const thumb = await sharpProvider.thumbnail(png, 6)
  const rotated = await sharpProvider.rotate(png, { angle: 90 })
  const flipped = await sharpProvider.flip(png)
  const flopped = await sharpProvider.flop(png)
  const webp = await sharpProvider.convert(png, 'webp', 75)
  const jpeg = await sharpProvider.convert(png, 'jpeg', 80)
  const tiff = await sharpProvider.convert(png, 'tiff')
  const opt = await sharpProvider.optimize(png, { format: 'png' })

  let limitErr = false
  try {
    await createSharp({ limitInputPixels: 50 }).resize(png, { width: 4, height: 4 })
  } catch {
    limitErr = true
  }

  const pick = (m) => ({ width: m.width, height: m.height, format: m.format, hasAlpha: m.hasAlpha })

  console.log(
    JSON.stringify(
      normalize({
        pngB64: png.toString('base64'),
        meta: {
          width: meta.width,
          height: meta.height,
          format: meta.format,
          hasAlpha: meta.hasAlpha,
          channels: meta.channels,
        },
        cover: pick(await sharpProvider.getMetadata(cover)),
        inside: pick(await sharpProvider.getMetadata(inside)),
        noEnlarge: pick(await sharpProvider.getMetadata(noEnlarge)),
        cropped: pick(await sharpProvider.getMetadata(cropped)),
        thumb: pick(await sharpProvider.getMetadata(thumb)),
        rotated: pick(await sharpProvider.getMetadata(rotated)),
        flipped: pick(await sharpProvider.getMetadata(flipped)),
        flopped: pick(await sharpProvider.getMetadata(flopped)),
        webp: pick(await sharpProvider.getMetadata(webp)),
        jpeg: pick(await sharpProvider.getMetadata(jpeg)),
        tiff: pick(await sharpProvider.getMetadata(tiff)),
        opt: pick(await sharpProvider.getMetadata(opt)),
        limitErr,
      }),
    ),
  )
} else if (kind === 'media-streaming-hls') {
  const segments = [
    { index: 0, duration: 6, uri: '/s1/seg-000.ts' },
    { index: 1, duration: 4.5, uri: '/s1/seg-001.ts' },
  ]
  const mediaPlaylist = generateMediaPlaylist(segments, { version: 3, playlistType: 'vod' })
  const masterPlaylist = generateMasterPlaylist([
    { profile: '720p', uri: '/s1/720p/index.m3u8', width: 1280, height: 720, bitrate: 2800000 },
    { profile: '480p', uri: '/s1/480p/index.m3u8', width: 854, height: 480, bitrate: 1400000 },
  ])

  const dir = mkdtempSync(join(tmpdir(), 'hls-ref-'))
  try {
    mkdirSync(join(dir, 'stream-1'), { recursive: true })
    writeFileSync(join(dir, 'stream-1', 'seg-000.ts'), Buffer.from('ts-packet-0'))
    const hls = createHls({ outputBasePath: dir, segmentDuration: 6, hlsVersion: 3 })
    const manifest = hls.generateManifest(segments, { segmentDuration: 6 })
    const seg0 = (await hls.getSegment('stream-1', 0)).toString('utf8')

    const errs = {}
    try {
      assertSafePathComponent('../etc', 'stream id')
    } catch (e) {
      errs.badComp = e.message
    }
    try {
      assertSafePathComponent('..', 'profile name')
    } catch (e) {
      errs.dotDot = e.message
    }
    try {
      assertSegmentIndex(-1)
    } catch (e) {
      errs.negIdx = e.message
    }
    try {
      resolveWithinBase('/tmp/hls', '../escape')
    } catch (e) {
      errs.escape = e.message
    }
    try {
      await hls.createStream('http://169.254.169.254/latest')
    } catch (e) {
      errs.ssrfUrl = e.message
    }
    try {
      await hls.createStream('relative/video.mp4')
    } catch (e) {
      errs.relPath = e.message
    }

    console.log(
      JSON.stringify(
        normalize({
          mediaPlaylist,
          masterPlaylist,
          manifest,
          seg0,
          validComp: assertSafePathComponent('stream_1-a.b', 'stream id'),
          validIdx: assertSegmentIndex(0),
          resolvedWithin: resolveWithinBase('/tmp/hls', 'stream-1', 'seg-000.ts'),
          errs,
        }),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (kind === 'pdf-pdfkit') {
  const pdf = createPdfKit({ defaultFont: 'Helvetica', defaultFontSize: 12 })
  const p1 = await pdf.fromHTML(
    '<h1>Invoice</h1><p>Hello <b>World</b> &amp; friends</p><ul><li>One</li><li>Two</li></ul>',
    { format: 'A4' },
  )
  const p2 = await pdf.fromTemplate(
    '<h2>Hi {{user.name}}</h2><p>Note: {{note}}</p>',
    {
      user: { name: 'Alice' },
      note: '<script>alert(1)</script>',
    },
    { format: 'Letter', landscape: true, margin: { top: '1in', left: '20mm' } },
  )
  const merged = await pdf.merge([p1, p2])
  const watermarked = await pdf.addWatermark(p1, 'CONFIDENTIAL', {
    fontSize: 36,
    rotation: -45,
    opacity: 0.2,
    color: '#ff0000',
  })

  console.log(
    JSON.stringify(
      normalize({
        p1Pages: await pdf.getPageCount(p1),
        p2Pages: await pdf.getPageCount(p2),
        mergedPages: await pdf.getPageCount(merged),
        wmPages: await pdf.getPageCount(watermarked),
        p1MetaPageCount: (await pdf.getMetadata(p1)).pageCount,
        p1StartsPdf: p1.subarray(0, 5).toString('latin1'),
        mergedStartsPdf: merged.subarray(0, 5).toString('latin1'),
        wmStartsPdf: watermarked.subarray(0, 5).toString('latin1'),
      }),
    ),
  )
} else if (kind === 'pdf-puppeteer') {
  const pdfKit = createPdfKit()
  const samplePdf = await pdfKit.fromHTML('<h1>Sample</h1><p>Page One</p>')
  globalThis.__mockPuppeteerPdf = {
    calls: [],
    samplePdfB64: samplePdf.toString('base64'),
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'puppeteer') {
        return {
          url:
            'data:text/javascript,' +
            encodeURIComponent(`
          const state = globalThis.__mockPuppeteerPdf
          const pdfBytes = Uint8Array.from(Buffer.from(state.samplePdfB64, 'base64'))
          export default {
            async launch() {
              return {
                connected: true,
                async newPage() {
                  return {
                    setDefaultTimeout() {},
                    async setRequestInterception() {},
                    on() {},
                    off() {},
                    async setContent(html) { state.calls.push({ kind: 'setContent', html }) },
                    async pdf(opts) { state.calls.push({ kind: 'pdf', opts }); return pdfBytes },
                    async close() {},
                  }
                },
                async close() {},
              }
            },
          }
        `),
          shortCircuit: true,
        }
      }
      return nextResolve(specifier, context)
    },
  })

  const { createProvider: createPuppeteerPdf } = await import('@molecule/api-pdf-puppeteer')
  const provider = createPuppeteerPdf({ reuseBrowser: false })
  const out1 = await provider.fromHTML('<p>Hello</p>', {
    format: 'Letter',
    landscape: true,
    margin: { top: '10mm', bottom: '10mm' },
    headerTemplate: '<div>Header</div>',
    printBackground: true,
    scale: 0.9,
  })
  const out2 = await provider.fromTemplate('<p>{{user.name}}</p>', {
    user: { name: '<img src="http://169.254.169.254/">' },
  })
  const merged = await provider.merge([out1, out2])
  const wm = await provider.addWatermark(out1, 'DRAFT')

  let dpiErr = ''
  try {
    await provider.toImages(out1, { dpi: 2000 })
  } catch (e) {
    dpiErr = e.message
  }
  let qualityErr = ''
  try {
    await provider.toImages(out1, { format: 'jpeg', quality: 120 })
  } catch (e) {
    qualityErr = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        samplePdfB64: samplePdf.toString('base64'),
        calls: globalThis.__mockPuppeteerPdf.calls,
        out1Pages: await provider.getPageCount(out1),
        mergedPages: await provider.getPageCount(merged),
        wmPages: await provider.getPageCount(wm),
        metaPageCount: (await provider.getMetadata(merged)).pageCount,
        dpiErr,
        qualityErr,
      }),
    ),
  )
} else if (kind === 'screenshots-puppeteer') {
  const png = await makeTestPng(320, 200, 0x224466ff)
  const jpeg = await (await Jimp.fromBuffer(png)).getBuffer('image/jpeg')

  globalThis.__mockPuppeteerShot = {
    calls: [],
    pngB64: png.toString('base64'),
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'puppeteer') {
        return {
          url:
            'data:text/javascript,' +
            encodeURIComponent(`
          const state = globalThis.__mockPuppeteerShot
          const pngBytes = Uint8Array.from(Buffer.from(state.pngB64, 'base64'))
          export default {
            async launch() {
              return {
                connected: true,
                async newPage() {
                  return {
                    setDefaultTimeout() {},
                    async setViewport(v) { state.calls.push({ kind: 'viewport', v }) },
                    async setRequestInterception() {},
                    on() {},
                    off() {},
                    async goto(url) { state.calls.push({ kind: 'goto', url }) },
                    async setContent(html) { state.calls.push({ kind: 'setContent', html }) },
                    async evaluate() { return 1200 },
                    async screenshot(opts) { state.calls.push({ kind: 'screenshot', opts }); return pngBytes },
                    async close() {},
                  }
                },
                async close() {},
              }
            },
          }
        `),
          shortCircuit: true,
        }
      }
      return nextResolve(specifier, context)
    },
  })

  const {
    createProvider: createScreenshots,
    SCREENSHOT_LIMITS,
    imageDimensions,
  } = await import('@molecule/api-screenshots-puppeteer')
  const shot = createScreenshots({ reuseBrowser: false })

  const errs = {}
  const tryCap = async (key, src, opts) => {
    try {
      await shot.capture(src, opts)
    } catch (e) {
      errs[key] = e.message
    }
  }
  await tryCap('neither', {})
  await tryCap('both', { url: 'https://example.com', html: '<p>a</p>' })
  await tryCap('badScheme', { url: 'file:///etc/passwd' })
  await tryCap('emptyHtml', { html: '' })
  await tryCap('badWidth', { html: '<p>a</p>' }, { width: 10 })
  await tryCap('badScale', { html: '<p>a</p>' }, { scale: 5 })
  await tryCap('badFormat', { html: '<p>a</p>' }, { format: 'gif' })
  await tryCap('badQuality', { html: '<p>a</p>' }, { quality: 101 })
  await tryCap('badDelay', { html: '<p>a</p>' }, { delayMs: 6000 })
  await tryCap('overBudget', { html: '<p>a</p>' }, { width: 3840, height: 2160, scale: 3 })
  await tryCap('privateLoopback', { url: 'http://127.0.0.1:8080/secret' })
  await tryCap('privateMetadata', { url: 'http://169.254.169.254/latest/meta-data/' })

  const captured = await shot.capture(
    { html: '<h1>Hello</h1>' },
    { width: 320, height: 200, format: 'png' },
  )

  console.log(
    JSON.stringify(
      normalize({
        limits: SCREENSHOT_LIMITS,
        pngB64: png.toString('base64'),
        jpegB64: jpeg.toString('base64'),
        pngDims: imageDimensions(png),
        jpegDims: imageDimensions(jpeg),
        invalidDims: imageDimensions(Buffer.from('not-an-image')) ?? null,
        errs,
        capturedDims: imageDimensions(captured),
      }),
    ),
  )
}
