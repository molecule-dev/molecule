import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as anim from '@molecule/api-animation-renderer'
import * as audio from '@molecule/api-audio-render'
import { bond, unbond } from '@molecule/api-bond'
import * as canvas from '@molecule/api-canvas-render'
import * as pptx from '@molecule/api-export-pptx'
import * as comp from '@molecule/api-image-compositor'
import * as qr from '@molecule/api-qr-code'
import * as video from '@molecule/api-video-render'
import * as wallet from '@molecule/api-wallet-pass'

const kind = process.argv[2]
const normalize = (v) => JSON.parse(JSON.stringify(v))

function makeResShim() {
  const out = { status: null, headers: {}, json: null, text: null, bufferB64: null, redirect: null }
  const res = {
    setHeader(n, v) {
      out.headers[n] = v
    },
    setStatus(s) {
      out.status = s
    },
    sendBuffer(b) {
      out.bufferB64 = Buffer.from(b).toString('base64')
    },
    sendText(t) {
      out.text = t
    },
    sendJson(j) {
      out.json = normalize(j)
    },
    redirect(u) {
      out.redirect = u
    },
  }
  return { out, res }
}

function makeFakeQueueProvider() {
  const sent = []
  return {
    sent,
    provider: {
      queue(name) {
        return {
          name,
          async send(msg) {
            sent.push({ queue: name, id: msg.id, body: msg.body })
            return msg.id
          },
          async sendBatch(msgs) {
            return msgs.map((m) => m.id)
          },
          async receive() {
            return []
          },
          subscribe() {
            return () => {}
          },
        }
      },
      async listQueues() {
        return []
      },
      async createQueue(name) {
        return this.queue(name)
      },
      async deleteQueue() {},
      async close() {},
    },
  }
}

if (kind === 'qr-code') {
  const m1 = qr.buildMatrix('https://molecule.dev', 'M', 2)
  const grid1 = []
  for (let r = 0; r < m1.moduleCount; r++) {
    let row = ''
    for (let c = 0; c < m1.moduleCount; c++) row += m1.isDark(r, c) ? '1' : '0'
    grid1.push(row)
  }
  const m2 = qr.buildMatrix('TICKET-9001-LONGER-PAYLOAD-0123456789-ABCDEFGHIJ', 'H', 4)
  const svg = await qr.generateQrCode('https://molecule.dev', {
    format: 'svg',
    size: 180,
    errorCorrection: 'M',
    margin: 2,
    fgColor: '#112233',
    bgColor: '#ffffff',
  })
  const dataUrl = await qr.generateQrCode('https://molecule.dev', {
    format: 'dataUrl',
    size: 120,
    errorCorrection: 'Q',
    margin: 1,
  })
  const png = await qr.generateQrCode('https://molecule.dev', {
    format: 'png',
    size: 100,
    errorCorrection: 'L',
    margin: 2,
    fgColor: '#000',
    bgColor: '#fff',
  })

  const handle = qr.createQrCodeHandler({
    maxSize: 512,
    defaultSize: 160,
    defaultFormat: 'png',
    validate: (v) => {
      if (v === 'forbidden') throw new Error('value rejected')
    },
  })
  const hSvg = makeResShim()
  await handle(
    {
      params: { value: 'hello%20world' },
      query: { format: 'svg', size: '128', errorCorrection: 'H', margin: '1' },
    },
    hSvg.res,
  )
  const hPng = makeResShim()
  await handle({ params: { value: 'hello' }, query: {} }, hPng.res)
  const hBad = makeResShim()
  await handle({ params: { value: 'hello' }, query: { size: '999' } }, hBad.res)
  const hMissing = makeResShim()
  await handle({ params: { value: '' }, query: {} }, hMissing.res)
  const hVal = makeResShim()
  await handle({ params: { value: 'forbidden' }, query: {} }, hVal.res)
  const hFmt = makeResShim()
  await handle({ params: { value: 'ok' }, query: { format: 'gif' } }, hFmt.res)

  const errs = {}
  try {
    qr.buildMatrix('')
  } catch (e) {
    errs.empty = e.message
  }
  try {
    qr.buildMatrix('x', 'M', -1)
  } catch (e) {
    errs.negMargin = e.message
  }
  try {
    qr.parseColor('red')
  } catch (e) {
    errs.badColor = e.message
  }
  try {
    await qr.generateQrCode('x', { format: 'bmp' })
  } catch (e) {
    errs.badFormat = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        contentTypes: { svg: qr.SVG_CONTENT_TYPE, png: qr.PNG_CONTENT_TYPE },
        parseColor: [qr.parseColor('#0f8'), qr.parseColor('#123456')],
        m1Count: m1.moduleCount,
        grid1,
        m2Count: m2.moduleCount,
        m2Path: qr.buildSvgPath(m2),
        svg,
        dataUrl,
        pngWidth: png.readUInt32BE(16),
        pngHeight: png.readUInt32BE(20),
        pngSig: png.subarray(0, 8).toString('hex'),
        handlers: {
          svg: hSvg.out,
          pngStatus: hPng.out.status,
          pngHeaders: hPng.out.headers,
          bad: hBad.out,
          missing: hMissing.out,
          val: hVal.out,
          fmt: hFmt.out,
        },
        errs,
      }),
    ),
  )
} else if (kind === 'image-compositor') {
  const colors = {
    transparent: comp.parseCssColor('transparent'),
    black: comp.parseCssColor('black'),
    white: comp.parseCssColor('white'),
    hex3: comp.parseCssColor('#f80'),
    hex4: comp.parseCssColor('#f808'),
    hex6: comp.parseCssColor('#112233'),
    hex8: comp.parseCssColor('#11223380'),
    rgb: comp.parseCssColor('rgb(10, 20, 30)'),
    rgba: comp.parseCssColor('rgba(100%, 50%, 0%, 0.5)'),
    invalid: comp.parseCssColor('not-a-color'),
  }
  const blends = {
    normal: comp.blendChannel('normal', 100, 200),
    multiply: comp.blendChannel('multiply', 128, 200),
    screen: comp.blendChannel('screen', 128, 200),
    overlayDark: comp.blendChannel('overlay', 100, 64),
    overlayLight: comp.blendChannel('overlay', 100, 200),
  }
  const lerped = comp.lerpRgba(
    { r: 0, g: 100, b: 200, a: 255 },
    { r: 200, g: 0, b: 100, a: 0 },
    0.25,
  )

  const fakeCodec = {
    async decode(buf) {
      // 2x2 solid green image encoded as raw 16 bytes
      return { data: Buffer.from(buf), width: 2, height: 2 }
    },
    async encode(raw, format, quality) {
      return Buffer.from(
        JSON.stringify({
          format,
          quality: quality ?? null,
          width: raw.width,
          height: raw.height,
          hex: raw.data.toString('hex'),
        }),
        'utf8',
      )
    },
    async resizeRaw(raw, width, height) {
      const out = Buffer.alloc(width * height * 4)
      for (let y = 0; y < height; y++) {
        const sy = Math.min(raw.height - 1, Math.floor((y / height) * raw.height))
        for (let x = 0; x < width; x++) {
          const sx = Math.min(raw.width - 1, Math.floor((x / width) * raw.width))
          raw.data.copy(
            out,
            (y * width + x) * 4,
            (sy * raw.width + sx) * 4,
            (sy * raw.width + sx) * 4 + 4,
          )
        }
      }
      return { data: out, width, height }
    },
  }

  const img2x2 = Buffer.from([0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 128, 0, 255, 0, 128])
  const mask2x2 = Buffer.from([255, 128, 64, 0])

  const doc = {
    width: 4,
    height: 4,
    background: '#204060',
    layers: [
      {
        kind: 'fill',
        color: 'rgba(255, 0, 0, 0.5)',
        position: { x: 0, y: 0, width: 3, height: 3 },
        blendMode: 'normal',
        opacity: 0.8,
      },
      {
        kind: 'gradient',
        gradient: {
          type: 'linear',
          x0: 0,
          y0: 0,
          x1: 1,
          y1: 0,
          stops: [
            { offset: 0, color: '#000000' },
            { offset: 1, color: '#ffffff' },
          ],
        },
        position: { x: 1, y: 1, width: 3, height: 2 },
        blendMode: 'multiply',
        opacity: 0.5,
      },
      {
        kind: 'gradient',
        gradient: {
          type: 'radial',
          cx: 0.5,
          cy: 0.5,
          r: 0.5,
          stops: [
            { offset: 0, color: '#ff00ff' },
            { offset: 1, color: 'transparent' },
          ],
        },
        position: { x: 0, y: 2, width: 2, height: 2 },
        blendMode: 'screen',
      },
      {
        kind: 'image',
        src: img2x2,
        position: { x: 2, y: 2, width: 2, height: 2 },
        blendMode: 'overlay',
        mask: { data: mask2x2, width: 2, height: 2 },
      },
    ],
  }

  const rgba = await comp.compositeRgba(doc, fakeCodec)
  const encoded = await comp.compositeImage(
    doc,
    { format: 'webp', quality: 85, resize: { width: 2, height: 2 } },
    { raster: fakeCodec },
  )

  const handler = comp.createImageCompositeHandler({
    filename: 'banner',
    deps: { raster: fakeCodec },
  })
  const hOk = makeResShim()
  await handler(
    {
      body: {
        doc: {
          width: 2,
          height: 2,
          background: '#ffffff',
          layers: [
            { kind: 'fill', color: '#ff0000', position: { x: 0, y: 0, width: 1, height: 2 } },
          ],
        },
        options: { format: 'jpeg', quality: 90 },
      },
    },
    hOk.res,
  )
  const hBad = makeResShim()
  await handler(
    {
      body: { doc: { width: 2, height: 2, layers: [{ kind: 'bogus', position: { x: 0, y: 0 } }] } },
    },
    hBad.res,
  )

  const bondErrs = {}
  unbond('image')
  try {
    comp.getRasterCodec()
  } catch (e) {
    bondErrs.unbonded = e.message
  }
  bond('image', { resize() {} })
  try {
    comp.getRasterCodec()
  } catch (e) {
    bondErrs.missingMethods = e.message
  }
  unbond('image')

  console.log(
    JSON.stringify(
      normalize({
        colors,
        blends,
        lerped,
        clamp: [comp.clamp(-5, 0, 10), comp.clamp(5, 0, 10), comp.clamp(15, 0, 10)],
        rgbaHex: rgba.data.toString('hex'),
        encodedJson: JSON.parse(encoded.toString('utf8')),
        formats: {
          ct: [
            comp.contentTypeForFormat('png'),
            comp.contentTypeForFormat('jpeg'),
            comp.contentTypeForFormat('webp'),
          ],
          ext: [
            comp.extensionForFormat('png'),
            comp.extensionForFormat('jpeg'),
            comp.extensionForFormat('webp'),
          ],
        },
        isCodec: [comp.isRasterCodec(fakeCodec), comp.isRasterCodec({}), comp.isRasterCodec(null)],
        hOk: hOk.out,
        hBad: hBad.out,
        bondErrs,
      }),
    ),
  )
} else if (kind === 'canvas-render') {
  const samplePngBytes = await qr.generateQrCode('x', { format: 'png', size: 25 })
  const doc = {
    width: 200,
    height: 100,
    background: '#f0f4f8',
    layers: [
      {
        kind: 'rect',
        x: 10,
        y: 12,
        width: 60,
        height: 30,
        radius: 6,
        fill: '#2563eb',
        stroke: '#1e3a8a',
        strokeWidth: 2,
        opacity: 0.9,
      },
      { kind: 'ellipse', x: 80, y: 20, width: 40, height: 20, fill: '#16a34a' },
      { kind: 'line', x1: 5, y1: 5, x2: 195, y2: 95, stroke: '#dc2626', strokeWidth: 1.5 },
      { kind: 'path', d: 'M10 80 L50 80 h20 v10 H10 Z', fill: '#f59e0b', stroke: '#000' },
      {
        kind: 'text',
        x: 100,
        y: 50,
        text: 'Hello & <World>',
        fontFamily: 'Inter',
        fontSize: 18,
        fontWeight: 'bold',
        italic: true,
        fill: '#111111',
        stroke: '#ffffff',
        strokeWidth: 0.5,
        align: 'center',
        baseline: 'middle',
      },
      {
        kind: 'image',
        x: 150,
        y: 10,
        width: 24,
        height: 24,
        data: `data:image/png;base64,${samplePngBytes.toString('base64')}`,
      },
      {
        kind: 'group',
        x: 5,
        y: 10,
        rotation: 15,
        scaleX: 1.5,
        scaleY: 0.5,
        opacity: 0.75,
        children: [{ kind: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#000' }],
      },
    ],
  }

  const svgRes = await canvas.renderCanvasDocument(doc, { format: 'svg', width: 400, height: 200 })
  const pdfRes = await canvas.renderCanvasDocument(doc, { format: 'pdf' })

  const trace = []
  canvas.setCanvasModule({
    createCanvas(w, h) {
      trace.push(['createCanvas', w, h])
      const ctx = {
        _fillStyle: '',
        _strokeStyle: '',
        _lineWidth: 1,
        _globalAlpha: 1,
        _font: '',
        _textAlign: 'left',
        _textBaseline: 'alphabetic',
        set fillStyle(v) {
          this._fillStyle = v
          trace.push(['fillStyle', v])
        },
        get fillStyle() {
          return this._fillStyle
        },
        set strokeStyle(v) {
          this._strokeStyle = v
          trace.push(['strokeStyle', v])
        },
        get strokeStyle() {
          return this._strokeStyle
        },
        set lineWidth(v) {
          this._lineWidth = v
          trace.push(['lineWidth', v])
        },
        get lineWidth() {
          return this._lineWidth
        },
        set globalAlpha(v) {
          this._globalAlpha = v
          trace.push(['globalAlpha', v])
        },
        get globalAlpha() {
          return this._globalAlpha
        },
        set font(v) {
          this._font = v
          trace.push(['font', v])
        },
        get font() {
          return this._font
        },
        set textAlign(v) {
          this._textAlign = v
          trace.push(['textAlign', v])
        },
        get textAlign() {
          return this._textAlign
        },
        set textBaseline(v) {
          this._textBaseline = v
          trace.push(['textBaseline', v])
        },
        get textBaseline() {
          return this._textBaseline
        },
        save() {
          trace.push(['save'])
        },
        restore() {
          trace.push(['restore'])
        },
        translate(x, y) {
          trace.push(['translate', x, y])
        },
        rotate(a) {
          trace.push(['rotate', Number(a.toFixed(6))])
        },
        scale(x, y) {
          trace.push(['scale', x, y])
        },
        beginPath() {
          trace.push(['beginPath'])
        },
        closePath() {
          trace.push(['closePath'])
        },
        rect(x, y, w, h) {
          trace.push(['rect', x, y, w, h])
        },
        moveTo(x, y) {
          trace.push(['moveTo', x, y])
        },
        lineTo(x, y) {
          trace.push(['lineTo', x, y])
        },
        ellipse(x, y, rx, ry, rot, s, e) {
          trace.push(['ellipse', x, y, rx, ry, rot, s, Number(e.toFixed(6))])
        },
        fill() {
          trace.push(['fill'])
        },
        stroke() {
          trace.push(['stroke'])
        },
        fillText(t, x, y) {
          trace.push(['fillText', t, x, y])
        },
        strokeText(t, x, y) {
          trace.push(['strokeText', t, x, y])
        },
        fillRect(x, y, w, h) {
          trace.push(['fillRect', x, y, w, h])
        },
        drawImage(img, x, y, w, h) {
          trace.push(['drawImage', typeof img, x, y, w, h])
        },
      }
      return { getContext: () => ctx, toBuffer: () => Buffer.from('FAKEPNG') }
    },
    async loadImage(src) {
      trace.push(['loadImage', typeof src === 'string' ? src.slice(0, 22) : 'buf'])
      return 'IMG_HANDLE'
    },
  })
  const pngSpyRes = await canvas.renderCanvasDocument(doc, { format: 'png', dpi: 2 })
  canvas.setCanvasModule(undefined)

  const handler = canvas.createCanvasRenderHandler({ filename: 'poster' })
  const hSvg = makeResShim()
  await handler({ body: { doc, options: { format: 'svg' } } }, hSvg.res)
  const hBad = makeResShim()
  await handler({ body: { doc, options: { format: 'gif' } } }, hBad.res)

  const errs = {}
  try {
    await canvas.renderPng({ width: 40000, height: 100, layers: [] }, { format: 'png' })
  } catch (e) {
    errs.limit = e.message
  }
  try {
    canvas.createCanvasRenderHandler({ filename: '../bad' })
  } catch (e) {
    errs.badFile = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        contentTypes: {
          png: canvas.PNG_CONTENT_TYPE,
          svg: canvas.SVG_CONTENT_TYPE,
          pdf: canvas.PDF_CONTENT_TYPE,
        },
        samplePngB64: samplePngBytes.toString('base64'),
        svg: svgRes.buffer.toString('utf8'),
        svgMeta: { contentType: svgRes.contentType, extension: svgRes.extension },
        pdfB64: pdfRes.buffer.toString('base64'),
        pdfMeta: { contentType: pdfRes.contentType, extension: pdfRes.extension },
        pngSpyBuf: pngSpyRes.buffer.toString('utf8'),
        trace,
        hSvg: hSvg.out,
        hBad: hBad.out,
        errs,
      }),
    ),
  )
} else if (kind === 'animation-renderer') {
  const doc = {
    width: 320,
    height: 180,
    fps: 10,
    duration: 0.5,
    background: '#111111',
    layers: [
      {
        id: 'box',
        kind: 'rect',
        shape: { x: 0, y: 0, width: 40, height: 20, fill: '#000000' },
        transform: { x: 10, y: 20, opacity: 1 },
        tracks: {
          'transform.x': [
            { time: 0, value: 0, easing: 'ease-in' },
            { time: 0.5, value: 100 },
          ],
          'transform.opacity': [
            { time: 0, value: 1, easing: 'ease-out' },
            { time: 0.5, value: 0 },
          ],
          fill: [
            { time: 0, value: '#000000', easing: 'linear' },
            { time: 0.5, value: '#ff8040' },
          ],
        },
      },
      {
        id: 'lbl',
        kind: 'text',
        shape: { x: 5, y: 5, text: 'Hi' },
        tracks: {
          'transform.rotation': [
            { time: 0, value: 0, easing: 'step' },
            { time: 0.25, value: 90, easing: 'ease-in-out' },
            { time: 0.5, value: 180 },
          ],
        },
      },
    ],
  }

  const easings = {
    linear: anim.applyEasing(0.25, 'linear'),
    step: anim.applyEasing(0.75, 'step'),
    easeIn: anim.applyEasing(0.5, 'ease-in'),
    easeOut: anim.applyEasing(0.5, 'ease-out'),
    easeInOutLow: anim.applyEasing(0.25, 'ease-in-out'),
    easeInOutHigh: anim.applyEasing(0.75, 'ease-in-out'),
    clampLow: anim.applyEasing(-1, 'linear'),
    clampHigh: anim.applyEasing(2, 'linear'),
  }
  const colors = {
    rgb: anim.lerpColor('#000000', '#ff8040', 0.5),
    rgba: anim.lerpColor('#00000000', '#ff0000ff', 0.5),
    nonHex: anim.lerpColor('red', 'blue', 0.25),
  }
  const snap0 = anim.snapshotAtTime(doc, 0)
  const snapMid = anim.snapshotAtTime(doc, 0.25)
  const lottie = anim.toLottie(doc, { fps: 10, width: 320, height: 180 })

  const renderedFrames = []
  const renderer = anim.createAnimationRenderer({
    canvas: {
      async renderFrame(snapshot, opts) {
        renderedFrames.push({ opts, layerCount: snapshot.layers.length })
        return { buffer: Buffer.from(`FRAME-${renderedFrames.length}`) }
      },
    },
    ffmpeg: {
      async encodeMp4(frames, opts) {
        return Buffer.from(`MP4:${opts.fps}:${opts.width}x${opts.height}:${frames.length}`)
      },
      async encodeGif(frames, opts) {
        return Buffer.from(`GIF:${opts.fps}:${opts.width}x${opts.height}:${frames.length}`)
      },
    },
  })
  const lottieJob = renderer.renderAnimation(doc, { format: 'lottie', jobId: 'job-lottie' })
  const lottieRes = await lottieJob.done
  const mp4Job = renderer.renderAnimation(doc, { format: 'mp4', jobId: 'job-mp4' })
  const mp4Res = await mp4Job.done
  const mp4Snap = renderer.getRenderStatus('job-mp4')
  const cancelFinished = renderer.cancelRender('job-mp4')

  anim.configureAnimationRenderer()
  const hPost = makeResShim()
  await anim.createAnimationRenderHandler()(
    { body: { doc, options: { format: 'lottie', jobId: 'http-1' } } },
    hPost.res,
  )
  // Wait microtask for lottie completion
  await new Promise((r) => setTimeout(r, 10))
  const hStatus = makeResShim()
  await anim.createAnimationStatusHandler()({ params: { id: 'http-1' } }, hStatus.res)
  const hDl = makeResShim()
  await anim.createAnimationStatusHandler()(
    { params: { id: 'http-1' }, query: { download: '1' } },
    hDl.res,
  )
  const hCancel409 = makeResShim()
  await anim.createAnimationCancelHandler()({ params: { id: 'http-1' } }, hCancel409.res)
  const h404 = makeResShim()
  await anim.createAnimationStatusHandler()({ params: { id: 'nope' } }, h404.res)

  console.log(
    JSON.stringify(
      normalize({
        easings,
        lerp: anim.lerp(10, 30, 0.25),
        colors,
        snap0,
        snapMid,
        lottie,
        lottieRes: {
          contentType: lottieRes.contentType,
          extension: lottieRes.extension,
          frameCount: lottieRes.frameCount,
          json: JSON.parse(lottieRes.buffer.toString('utf8')),
        },
        mp4Res: {
          contentType: mp4Res.contentType,
          extension: mp4Res.extension,
          frameCount: mp4Res.frameCount,
          body: mp4Res.buffer.toString('utf8'),
        },
        mp4Snap,
        cancelFinished,
        renderedFrames,
        hPost: hPost.out,
        hStatus: hStatus.out,
        hDlHeaders: hDl.out.headers,
        hDlStatus: hDl.out.status,
        hCancel409: hCancel409.out,
        h404: h404.out,
      }),
    ),
  )
} else if (kind === 'export-pptx') {
  const samplePng = await qr.generateQrCode('pptx', { format: 'png', size: 25 })
  const deck = {
    title: 'Q1 Report: /Bad*Chars?',
    author: 'Alice',
    subject: 'Quarterly',
    company: 'Molecule Dev, Inc.',
    slides: [
      {
        layout: 'widescreen',
        background: '#ffffff',
        notes: 'Speaker note for slide 1',
        elements: [
          {
            kind: 'text',
            x: 0.5,
            y: 0.5,
            w: 8,
            h: 1,
            body: 'Hello\nWorld',
            fontFace: 'Arial',
            fontSize: 24,
            color: '#1f2937',
            bold: true,
            align: 'center',
            valign: 'middle',
          },
          {
            kind: 'shape',
            shape: 'roundedRect',
            x: 1,
            y: 2,
            w: 3,
            h: 1.5,
            fill: '#2563eb',
            line: '#1e40af',
            lineWidth: 2,
            rectRadius: 0.2,
          },
          {
            kind: 'image',
            x: 5,
            y: 2,
            w: 2,
            h: 2,
            data: `data:image/png;base64,${samplePng.toString('base64')}`,
            altText: 'QR',
          },
        ],
      },
      {
        elements: [
          {
            kind: 'chart',
            chart: 'bar',
            x: 1,
            y: 1,
            w: 8,
            h: 4,
            title: 'Sales',
            series: [
              {
                name: '2026',
                data: [
                  { label: 'Q1', value: 10 },
                  { label: 'Q2', value: 25 },
                ],
              },
            ],
          },
          { kind: 'image', x: 9.5, y: 1, w: 2, h: 2, src: 'logo.png' },
        ],
      },
    ],
  }

  const exported = await pptx.exportPptx(deck, {
    resolveImage: () => samplePng,
  })

  const handler = pptx.createPptxExportHandler()
  const hOk = makeResShim()
  await handler(
    {
      body: {
        deck: {
          title: 'Simple',
          slides: [{ elements: [{ kind: 'text', x: 1, y: 1, w: 4, h: 1, body: 'Hi' }] }],
        },
        options: { filename: 'custom-name' },
      },
    },
    hOk.res,
  )
  const hNoResolver = makeResShim()
  await handler(
    {
      body: {
        slides: [{ elements: [{ kind: 'image', x: 1, y: 1, w: 2, h: 2, src: '/etc/passwd' }] }],
      },
    },
    hNoResolver.res,
  )

  const errs = {}
  try {
    pptx.assertSafeImageFormat({ bytes: Buffer.from('icns\x00\x00\x00\x08') })
  } catch (e) {
    errs.icns = e.message
  }
  try {
    pptx.assertSafeImageFormat({ bytes: Buffer.from([0xff, 0x0a, 0x00, 0x00]) })
  } catch (e) {
    errs.jxl = e.message
  }
  try {
    pptx.assertSafeImageFormat({ bytes: Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00') })
  } catch (e) {
    errs.heif = e.message
  }
  try {
    await pptx.exportPptx({
      slides: [{ elements: [{ kind: 'image', x: 0, y: 0, w: 1, h: 1, src: 'a.png' }] }],
    })
  } catch (e) {
    errs.noResolver = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        contentType: pptx.PPTX_CONTENT_TYPE,
        samplePngB64: samplePng.toString('base64'),
        filenames: [
          pptx.sanitizeFilename('Q1 Report: /Bad*Chars?'),
          pptx.sanitizeFilename('already.pptx'),
          pptx.sanitizeFilename('   '),
        ],
        blocked: [
          pptx.sniffBlockedFormat(Buffer.from('icns1234')),
          pptx.sniffBlockedFormat(Buffer.from([0xff, 0x0a, 1, 2])),
          pptx.sniffBlockedFormat(Buffer.from('\x00\x00\x00\x14ftypjxl ')),
          pptx.sniffBlockedFormat(Buffer.from('\x00\x00\x00\x14ftypheic')),
          pptx.sniffBlockedFormat(samplePng),
        ],
        blockedLabels: [
          pptx.blockedFormatFromLabel('icon.icns'),
          pptx.blockedFormatFromLabel('image/jxl'),
          pptx.blockedFormatFromLabel('photo.heic'),
          pptx.blockedFormatFromLabel('image/png'),
        ],
        mimes: [
          pptx.sniffImageMime(samplePng),
          pptx.sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
          pptx.sniffImageMime(Buffer.from('GIF89a')),
          pptx.sniffImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP')),
          pptx.sniffImageMime(Buffer.from('BM\x00\x00')),
          pptx.sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
          pptx.sniffImageMime(Buffer.from('plain text')) ?? null,
        ],
        exportedMeta: {
          filename: exported.filename,
          contentType: exported.contentType,
          startsPk: exported.buffer.subarray(0, 2).toString('ascii'),
        },
        hOkStatus: hOk.out.status,
        hOkHeaders: {
          ct: hOk.out.headers['Content-Type'],
          cd: hOk.out.headers['Content-Disposition'],
        },
        hNoResolver: hNoResolver.out,
        errs,
      }),
    ),
  )
} else if (kind === 'wallet-pass') {
  const zipBuf = wallet.buildZipBuffer([
    { name: 'hello.txt', data: Buffer.from('Hello World', 'utf8') },
    { name: 'café.txt', data: Buffer.from('utf8 name', 'utf8') },
  ])

  const { generateKeyPairSync } = await import('node:crypto')
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })

  const jwtEvent = wallet.createGoogleWalletJwt(
    { id: '123.event-cls' },
    { id: '123.event-obj', classId: '123.event-cls', state: 'ACTIVE' },
    { clientEmail: 'issuer@example.iam.gserviceaccount.com', privateKey },
    ['https://example.com'],
    'eventTicket',
  )
  const jwtCoupon = wallet.createGoogleWalletJwt(
    { id: '123.coupon-cls' },
    { id: '123.coupon-obj', classId: '123.coupon-cls', state: 'ACTIVE' },
    { clientEmail: 'issuer@example.iam.gserviceaccount.com', privateKey },
    undefined,
    'coupon',
  )
  const decodeJwt = (t) => {
    const [h, p] = t.split('.')
    return {
      header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')),
      payload: JSON.parse(Buffer.from(p, 'base64url').toString('utf8')),
    }
  }

  const gHandler = wallet.createGoogleWalletPassHandler({
    saveUrlPrefix: 'https://pay.test/save/',
    resolve: async (id) =>
      id === 'p1'
        ? {
            passClass: { id: '123.cls' },
            passObject: { id: '123.obj', classId: '123.cls' },
            serviceAccount: { clientEmail: 'issuer@example.iam.gserviceaccount.com', privateKey },
            passType: 'loyalty',
          }
        : undefined,
  })
  const hGoogleOk = makeResShim()
  await gHandler({ params: { passId: 'p1' } }, hGoogleOk.res)
  const hGoogle404 = makeResShim()
  await gHandler({ params: { passId: 'missing' } }, hGoogle404.res)
  const hGoogle400 = makeResShim()
  await gHandler({ params: { passId: '' } }, hGoogle400.res)

  const errs = {}
  try {
    wallet.createGoogleWalletJwt(
      { id: '1' },
      { id: '2', classId: '1' },
      { clientEmail: 'a@b.com', privateKey: 'not-a-key' },
    )
  } catch (e) {
    errs.badGoogleKey = e.message
  }
  try {
    await wallet.createApplePass(
      {
        formatVersion: 1,
        passTypeIdentifier: 'p',
        teamIdentifier: 't',
        serialNumber: 's',
        organizationName: 'o',
        description: 'd',
      },
      { signerCertPem: 'bad', signerKeyPem: 'bad', wwdrCertPem: 'bad' },
      { '../escape.png': Buffer.from('x') },
    )
  } catch (e) {
    errs.badAsset = e.message
  }
  try {
    await wallet.createApplePass(
      {
        formatVersion: 1,
        passTypeIdentifier: 'p',
        teamIdentifier: 't',
        serialNumber: 's',
        organizationName: 'o',
        description: 'd',
      },
      { signerCertPem: 'bad', signerKeyPem: 'bad', wwdrCertPem: 'bad' },
    )
  } catch (e) {
    errs.badCert = e.message
  }

  console.log(
    JSON.stringify(
      normalize({
        contentType: wallet.PKPASS_CONTENT_TYPE,
        crc32: wallet.crc32(Buffer.from('123456789', 'utf8')),
        sha1Hex: wallet.sha1Hex(Buffer.from('hello', 'utf8')),
        zipB64: zipBuf.toString('base64'),
        privateKey,
        publicKey,
        jwtEventDecoded: decodeJwt(jwtEvent),
        jwtCouponDecoded: decodeJwt(jwtCoupon),
        hGoogleOkPrefix: hGoogleOk.out.redirect.slice(0, 'https://pay.test/save/'.length),
        hGoogleOkPayload: decodeJwt(hGoogleOk.out.redirect.slice('https://pay.test/save/'.length))
          .payload,
        hGoogle404: hGoogle404.out,
        hGoogle400: hGoogle400.out,
        errs,
      }),
    ),
  )
} else if (kind === 'audio-render') {
  const session = {
    duration: 12,
    masterVolume: 0.9,
    channels: [
      {
        id: 'drums',
        volume: 0.8,
        pan: -0.25,
        effects: [
          { kind: 'gain', params: { gain: 1.5 } },
          { kind: 'lowpass', params: { frequency: 8000 } },
          { kind: 'highpass', params: { f: 80 } },
          { kind: 'reverb', params: { delays: '40', decays: '0.3' } },
          { kind: 'unknown-fx' },
        ],
        clips: [
          { audioUrl: '/media/kick.wav', startTime: 0, duration: 4 },
          { audioUrl: '/media/snare.wav', startTime: 1.5, duration: 2, sourceOffset: 0.25 },
        ],
      },
      {
        id: 'muted_ch',
        muted: true,
        clips: [{ audioUrl: '/media/ignored.wav', startTime: 0, duration: 1 }],
      },
      {
        id: 'vox',
        clips: [{ audioUrl: '/media/vox.wav', startTime: 2, duration: 5 }],
      },
    ],
  }

  const cmdMp3 = audio.buildFfmpegArgs(
    session,
    { format: 'mp3', sampleRate: 48000, channels: 2, bitrate: '256k' },
    '/out/mix.mp3',
  )
  const cmdSilentWav = audio.buildFfmpegArgs(
    { duration: 3, channels: [] },
    { format: 'wav', sampleRate: 44100, channels: 1 },
    '/out/silent.wav',
  )
  const cmdRemoteFlac = audio.buildFfmpegArgs(
    {
      duration: 2,
      channels: [
        {
          id: 'c1',
          clips: [{ audioUrl: 'https://cdn.example.com/a.wav', startTime: 0, duration: 2 }],
        },
      ],
    },
    { format: 'flac', sampleRate: 44100, channels: 2, allowRemoteSources: true },
    '/out/r.flac',
  )

  const dir = mkdtempSync(join(tmpdir(), 'audio-ref-'))
  const mediaRoot = join(dir, 'media')
  const outputDir = join(dir, 'out')
  mkdirSync(mediaRoot, { recursive: true })
  mkdirSync(outputDir, { recursive: true })
  const clipFile = join(mediaRoot, 'clip.wav')
  writeFileSync(clipFile, Buffer.from('RIFF'))

  const fakeQ = makeFakeQueueProvider()
  bond('queue', fakeQ.provider)
  audio.resetJobStore()

  try {
    const routes = audio.createAudioRenderRoutes({ mediaRoot, outputDir })
    const hEnq = makeResShim()
    await routes.enqueue(
      {
        body: {
          session: {
            duration: 4,
            channels: [{ id: 'ch1', clips: [{ audioUrl: 'clip.wav', startTime: 0, duration: 4 }] }],
          },
          options: { format: 'wav', sampleRate: 44100, channels: 2 },
        },
      },
      hEnq.res,
    )
    const jobId = hEnq.out.json.id
    const hStat = makeResShim()
    await routes.status({ params: { id: jobId } }, hStat.res)
    const hCancel1 = makeResShim()
    await routes.cancel({ params: { id: jobId } }, hCancel1.res)
    const hCancel2 = makeResShim()
    await routes.cancel({ params: { id: jobId } }, hCancel2.res)
    const hBadUrl = makeResShim()
    await routes.enqueue(
      {
        body: {
          session: {
            duration: 4,
            channels: [
              {
                id: 'ch1',
                clips: [{ audioUrl: 'http://169.254.169.254/a', startTime: 0, duration: 4 }],
              },
            ],
          },
        },
      },
      hBadUrl.res,
    )

    const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })
    const errs = {}
    try {
      audio.sanitizeAudioPath('-evil', 'path')
    } catch (e) {
      errs.dash = e.message
    }
    try {
      audio.sanitizeAudioPath('a\nb', 'path')
    } catch (e) {
      errs.ctrl = e.message
    }
    try {
      audio.sanitizeAudioPath('../a', 'path')
    } catch (e) {
      errs.trav = e.message
    }
    try {
      audio.assertSafeChannelId('bad id!')
    } catch (e) {
      errs.badCh = e.message
    }
    try {
      audio.assertAllowedAudioFormat('ogg')
    } catch (e) {
      errs.badFmt = e.message
    }

    console.log(
      JSON.stringify(
        normalize({
          defaultQueue: audio.DEFAULT_AUDIO_RENDER_QUEUE,
          cmdMp3,
          cmdSilentWav,
          cmdRemoteFlac,
          describeEnoent: audio.describeSpawnFailure(enoent, '/usr/bin/ffmpeg'),
          describeOther: audio.describeSpawnFailure(new Error('boom'), '/usr/bin/ffmpeg'),
          hasTrav: [audio.hasTraversalSegment('a/../b'), audio.hasTraversalSegment('a/b.wav')],
          hEnqStatus: hEnq.out.status,
          hStatStatus: hStat.out.status,
          hStatJobStatus: hStat.out.json.status,
          hCancel1Status: hCancel1.out.status,
          hCancel1JobStatus: hCancel1.out.json.status,
          hCancel2: hCancel2.out,
          hBadUrl: hBadUrl.out,
          errs,
        }),
      ),
    )
  } finally {
    unbond('queue')
    audio.resetJobStore()
    rmSync(dir, { recursive: true, force: true })
  }
} else if (kind === 'video-render') {
  const timeline = {
    duration: 10,
    resolution: { width: 1280, height: 720 },
    fps: 30,
    tracks: [
      {
        id: 'v1',
        kind: 'video',
        clips: [
          { id: 'c1', source: '/media/intro.mp4', start: 0, duration: 5, sourceStart: 1.5 },
          { id: 'c2', source: '/media/main.mp4', start: 5, duration: 5 },
        ],
        effects: [
          { id: 'e1', kind: 'fade-in', start: 0, duration: 1 },
          { id: 'e2', kind: 'fade-out', start: 9, duration: 1 },
          {
            id: 'e3',
            kind: 'crop',
            start: 0,
            duration: 10,
            params: { width: 640, height: 360, x: 10, y: 20 },
          },
          { id: 'e4', kind: 'scale', start: 0, duration: 10, params: { width: 1280, height: 720 } },
          { id: 'e5', kind: 'volume', start: 0, duration: 10, params: { level: 0.8 } },
        ],
      },
    ],
  }

  const argvMp4 = video.buildFfmpegArgs({
    jobId: 'vrj_test1',
    timeline,
    options: { format: 'mp4', codec: 'libx264', crf: 23, outputPath: '/out/final.mp4' },
  })
  const argvWebmRemote = video.buildFfmpegArgs({
    jobId: 'vrj_test2',
    timeline: {
      duration: 4,
      resolution: { width: 640, height: 480 },
      fps: 24,
      tracks: [
        {
          id: 'v1',
          kind: 'video',
          clips: [{ id: 'c1', source: 'https://cdn.example.com/v.mp4', start: 0, duration: 4 }],
        },
      ],
    },
    options: {
      format: 'webm',
      codec: 'libvpx-vp9',
      resolution: { width: 320, height: 240 },
      fps: 15,
      allowRemoteSources: true,
      outputPath: '/out/out.webm',
    },
  })

  const dir = mkdtempSync(join(tmpdir(), 'video-ref-'))
  const mediaRoot = join(dir, 'media')
  const outputDir = join(dir, 'out')
  mkdirSync(mediaRoot, { recursive: true })
  mkdirSync(outputDir, { recursive: true })
  writeFileSync(join(mediaRoot, 'clip.mp4'), Buffer.from('mp4'))

  const fakeQ = makeFakeQueueProvider()
  bond('queue', fakeQ.provider)
  video.setJobStore(video.createMemoryJobStore())

  try {
    const enqueue = video.createEnqueueRenderHandler({ mediaRoot, outputDir })
    const getStatus = video.createGetRenderStatusHandler()
    const cancel = video.createCancelRenderHandler()

    const hEnq = makeResShim()
    await enqueue(
      {
        body: {
          timeline: {
            duration: 5,
            resolution: { width: 640, height: 360 },
            fps: 30,
            tracks: [
              {
                id: 'v1',
                kind: 'video',
                clips: [{ id: 'c1', source: 'clip.mp4', start: 0, duration: 5 }],
              },
            ],
          },
          options: { format: 'mp4', crf: 20 },
        },
      },
      hEnq.res,
    )
    const jobId = hEnq.out.json.jobId
    const hStat = makeResShim()
    await getStatus({ params: { id: jobId } }, hStat.res)
    const hCancel = makeResShim()
    await cancel({ params: { id: jobId } }, hCancel.res)
    const h404 = makeResShim()
    await getStatus({ params: { id: 'missing-id' } }, h404.res)
    const hBadTrav = makeResShim()
    await enqueue(
      {
        body: {
          timeline: {
            duration: 5,
            resolution: { width: 640, height: 360 },
            fps: 30,
            tracks: [
              {
                id: 'v1',
                kind: 'video',
                clips: [{ id: 'c1', source: '../secret.mp4', start: 0, duration: 5 }],
              },
            ],
          },
        },
      },
      hBadTrav.res,
    )

    // Worker processRenderJob test with fake runner
    const store = video.createMemoryJobStore()
    await store.set('vrj_worker1', { status: 'queued' })
    const workerOut = join(outputDir, 'worker-result.mp4')
    const workerFinal = await video.processRenderJob(
      {
        jobId: 'vrj_worker1',
        timeline: {
          duration: 10,
          resolution: { width: 640, height: 360 },
          fps: 30,
          tracks: [
            {
              id: 'v1',
              kind: 'video',
              clips: [{ id: 'c1', source: join(mediaRoot, 'clip.mp4'), start: 0, duration: 5 }],
            },
          ],
        },
        options: { format: 'mp4', codec: 'libx264', outputPath: workerOut },
      },
      {
        jobStore: store,
        ffmpegRunner(args) {
          const stagedPath = args[args.length - 1]
          writeFileSync(stagedPath, Buffer.from('RENDERED-MP4'))
          const emitter = new EventEmitter()
          const stderr = new EventEmitter()
          queueMicrotask(() => {
            stderr.emit('data', 'frame=100 time=00:00:05.00 bitrate=1000kbits/s')
            emitter.emit('close', 0)
          })
          return { stderr, on: emitter.on.bind(emitter), kill: () => true }
        },
      },
    )

    const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })
    const errs = {}
    try {
      video.assertSafePath('-i', 'clip.source')
    } catch (e) {
      errs.dash = e.message
    }
    try {
      video.assertSafePath('bad space.mp4', 'clip.source')
    } catch (e) {
      errs.chars = e.message
    }
    try {
      video.assertEvenDimension(641, 'width')
    } catch (e) {
      errs.odd = e.message
    }
    try {
      video.assertAllowedFormat('avi')
    } catch (e) {
      errs.fmt = e.message
    }
    try {
      video.assertAllowedCodec('mpeg2')
    } catch (e) {
      errs.codec = e.message
    }

    console.log(
      JSON.stringify(
        normalize({
          argvMp4,
          argvWebmRemote,
          progress: [
            video.parseFfmpegProgressSeconds('frame=10 time=00:00:02.50 speed=1x'),
            video.parseFfmpegProgressSeconds('time=00:00:01.00\ntime=01:02:03.25'),
            video.parseFfmpegProgressSeconds('no time here') ?? null,
          ],
          actionableEnoent: video.toActionableSpawnError(enoent, '/opt/ffmpeg').message,
          hEnqStatus: hEnq.out.status,
          hStat: hStat.out,
          hCancelStatus: hCancel.out.status,
          hCancelState: hCancel.out.json.status,
          h404: h404.out,
          hBadTrav: hBadTrav.out,
          workerFinalStatus: workerFinal.status,
          workerFinalProgress: workerFinal.progress,
          errs,
        }),
      ),
    )
  } finally {
    unbond('queue')
    video.setJobStore(undefined)
    rmSync(dir, { recursive: true, force: true })
  }
}
