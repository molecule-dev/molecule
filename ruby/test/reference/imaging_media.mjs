import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bond, reset } from '@molecule/api-bond'
import * as canvasPkg from '@molecule/api-canvas-render'
import * as compPkg from '@molecule/api-image-compositor'
import * as jimpPkg from '@molecule/api-image-jimp'
import * as sharpPkg from '@molecule/api-image-sharp'
import * as hlsPkg from '@molecule/api-media-streaming-hls'
import * as hbsPkg from '@molecule/api-templating-handlebars'
import * as mjmlPkg from '@molecule/api-templating-mjml'
import * as readPkg from '@molecule/api-web-content-readability'
import { PNG } from 'pngjs'

const out = {}

// Build deterministic 8x6 RGBA test PNG
function makeTestPng() {
  const png = new PNG({ width: 8, height: 6 })
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 8; x++) {
      const i = (y * 8 + x) * 4
      png.data[i] = x * 32
      png.data[i + 1] = y * 48
      png.data[i + 2] = 180
      png.data[i + 3] = x === 0 && y === 0 ? 128 : 255
    }
  }
  return PNG.sync.write(png)
}
const samplePng = makeTestPng()
out.samplePngB64 = samplePng.toString('base64')

// 9. @molecule/api-image-sharp
{
  const sh = sharpPkg.createProvider({ defaultJpegQuality: 85 })
  const meta = await sh.getMetadata(samplePng)
  const resizedCover = await sh.getMetadata(
    await sh.resize(samplePng, { width: 4, height: 4, fit: 'cover' }),
  )
  const resizedFill = await sh.getMetadata(
    await sh.resize(samplePng, { width: 12, height: 4, fit: 'fill' }),
  )
  const resizedContain = await sh.getMetadata(
    await sh.resize(samplePng, { width: 10, height: 10, fit: 'contain', background: '#ffffff' }),
  )
  const resizedNoEnlarge = await sh.getMetadata(
    await sh.resize(samplePng, { width: 20, height: 20, withoutEnlargement: true }),
  )
  const cropped = await sh.getMetadata(
    await sh.crop(samplePng, { left: 2, top: 1, width: 4, height: 3 }),
  )
  const thumb = await sh.getMetadata(await sh.thumbnail(samplePng, 4))
  const rot90 = await sh.getMetadata(await sh.rotate(samplePng, { angle: 90 }))
  const flipped = await sh.getMetadata(await sh.flip(samplePng))
  const flopped = await sh.getMetadata(await sh.flop(samplePng))
  const formats = {}
  for (const fmt of ['png', 'jpeg', 'webp', 'gif', 'tiff']) {
    const converted = await sh.convert(samplePng, fmt, 80)
    const m = await sh.getMetadata(converted)
    formats[fmt] = { width: m.width, height: m.height, format: m.format }
  }
  const optJpg = await sh.getMetadata(await sh.optimize(samplePng, { format: 'jpeg', quality: 75 }))
  const sampleWebp = await sh.convert(samplePng, 'webp', 80)
  out.sampleWebpB64 = sampleWebp.toString('base64')
  out.imageSharp = {
    meta: {
      width: meta.width,
      height: meta.height,
      format: meta.format,
      size: meta.size,
      hasAlpha: meta.hasAlpha,
      channels: meta.channels,
    },
    resizedCover: [resizedCover.width, resizedCover.height],
    resizedFill: [resizedFill.width, resizedFill.height],
    resizedContain: [resizedContain.width, resizedContain.height],
    resizedNoEnlarge: [resizedNoEnlarge.width, resizedNoEnlarge.height],
    cropped: [cropped.width, cropped.height],
    thumb: [thumb.width, thumb.height],
    rot90: [rot90.width, rot90.height],
    flipped: [flipped.width, flipped.height],
    flopped: [flopped.width, flopped.height],
    formats,
    optJpg: [optJpg.width, optJpg.height, optJpg.format],
  }
}

// 10. @molecule/api-image-jimp
{
  const jm = jimpPkg.createProvider({ defaultJpegQuality: 80 })
  const meta = await jm.getMetadata(samplePng)
  const rW = await jm.getMetadata(await jm.resize(samplePng, { width: 4 }))
  const rWH = await jm.getMetadata(await jm.resize(samplePng, { width: 6, height: 4 }))
  const cropM = await jm.getMetadata(
    await jm.crop(samplePng, { left: 1, top: 1, width: 4, height: 3 }),
  )
  const thumbM = await jm.getMetadata(await jm.thumbnail(samplePng, 4))
  const rotM = await jm.getMetadata(await jm.rotate(samplePng, { angle: 90 }))
  const flipM = await jm.getMetadata(await jm.flip(samplePng))
  const flopM = await jm.getMetadata(await jm.flop(samplePng))
  const fmts = {}
  for (const fmt of ['png', 'jpeg', 'gif', 'tiff']) {
    const m = await jm.getMetadata(await jm.convert(samplePng, fmt, 75))
    fmts[fmt] = [m.width, m.height, m.format]
  }
  const optM = await jm.getMetadata(await jm.optimize(samplePng, { format: 'jpeg', quality: 70 }))
  const webpBuf = Buffer.from(out.sampleWebpB64, 'base64')
  const avifBuf = Buffer.from([
    0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0,
  ])
  const errs = []
  for (const [label, fn] of [
    ['out_webp', () => jm.convert(samplePng, 'webp')],
    ['out_avif', () => jm.optimize(samplePng, { format: 'avif' })],
    ['in_webp', () => jm.getMetadata(webpBuf)],
    ['in_avif', () => jm.resize(avifBuf, { width: 4 })],
  ]) {
    try {
      await fn()
    } catch (e) {
      errs.push([label, e.message])
    }
  }
  out.imageJimp = {
    supported: [...jimpPkg.getSupportedFormats()],
    meta,
    rW: [rW.width, rW.height],
    rWH: [rWH.width, rWH.height],
    cropM: [cropM.width, cropM.height],
    thumbM: [thumbM.width, thumbM.height],
    rotM: [rotM.width, rotM.height],
    flipM: [flipM.width, flipM.height],
    flopM: [flopM.width, flopM.height],
    fmts,
    optM: [optM.width, optM.height, optM.format],
    errs,
  }
}

// 11. @molecule/api-image-compositor
{
  const colors = [
    'transparent',
    'black',
    'white',
    '#f0a',
    '#f0a8',
    '#112233',
    '#11223380',
    'rgb(10, 20, 30)',
    'rgba(100%, 50%, 0%, 0.5)',
    'rgba(10 20 30 / 50%)',
    'invalid',
    '',
  ].map((s) => [s, compPkg.parseCssColor(s)])
  const blends = ['normal', 'multiply', 'screen', 'overlay'].flatMap((m) =>
    [
      [100, 50],
      [200, 180],
      [0, 255],
    ].map(([s, d]) => [m, s, d, compPkg.blendChannel(m, s, d)]),
  )
  const stubRaster = {
    async decode(buf) {
      return { data: Buffer.from(buf), width: 2, height: 2 }
    },
    async encode(raw, fmt, q) {
      return Buffer.from(
        JSON.stringify({ fmt, q: q ?? null, w: raw.width, h: raw.height, px: [...raw.data] }),
      )
    },
    async resizeRaw(raw, w, h) {
      return { data: Buffer.alloc(w * h * 4, 42), width: w, height: h }
    },
  }
  const maskData = Buffer.from([255, 128, 0, 255])
  const imgSrc = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 128])
  const doc = {
    width: 4,
    height: 4,
    background: '#ffffff',
    layers: [
      {
        kind: 'fill',
        color: 'rgba(0, 100, 200, 0.5)',
        position: { x: 0, y: 0, width: 4, height: 4 },
        blendMode: 'multiply',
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
            { offset: 0, color: '#ff0000' },
            { offset: 1, color: '#0000ff' },
          ],
        },
        position: { x: 1, y: 1, width: 3, height: 2 },
        blendMode: 'screen',
        opacity: 0.6,
      },
      {
        kind: 'gradient',
        gradient: {
          type: 'radial',
          cx: 0.5,
          cy: 0.5,
          r: 0.5,
          stops: [
            { offset: 0, color: '#00ff00' },
            { offset: 1, color: 'transparent' },
          ],
        },
        position: { x: 0, y: 2, width: 4, height: 2 },
        blendMode: 'overlay',
      },
      {
        kind: 'image',
        src: imgSrc,
        position: { x: -1, y: 0, width: 2, height: 2 },
        mask: { data: maskData, width: 2, height: 2 },
      },
    ],
  }
  const flat = await compPkg.compositeRgba(doc, stubRaster)
  const encoded = JSON.parse(
    (
      await compPkg.compositeImage(doc, { format: 'webp', quality: 90 }, { raster: stubRaster })
    ).toString(),
  )
  const encodedResized = JSON.parse(
    (
      await compPkg.compositeImage(
        doc,
        { format: 'jpeg', resize: { width: 2, height: 2 } },
        { raster: stubRaster },
      )
    ).toString(),
  )

  reset()
  let noBondErr = null
  try {
    compPkg.getRasterCodec()
  } catch (e) {
    noBondErr = e.message
  }
  bond('image', { resize: () => {} })
  let badBondErr = null
  try {
    compPkg.getRasterCodec()
  } catch (e) {
    badBondErr = e.message
  }
  reset()

  const handlerResults = []
  const runHandler = async (label, body, opts = {}) => {
    const h = compPkg.createImageCompositeHandler({ deps: { raster: stubRaster }, ...opts })
    const headers = {}
    let status = null
    let json = null
    let bufLen = null
    await h(
      { body },
      {
        setHeader: (k, v) => {
          headers[k] = v
        },
        setStatus: (s) => {
          status = s
        },
        sendBuffer: (b) => {
          bufLen = b.byteLength
        },
        sendJson: (j) => {
          json = j
        },
      },
    )
    handlerResults.push({ label, status, headers, json, bufLen })
  }
  await runHandler(
    'ok',
    {
      doc: {
        width: 2,
        height: 2,
        layers: [
          { kind: 'image', src: { type: 'Buffer', data: [...imgSrc] }, position: { x: 0, y: 0 } },
        ],
      },
      options: { format: 'jpeg' },
    },
    { filename: 'out' },
  )
  await runHandler('not_obj', null)
  await runHandler('no_doc', {})
  await runHandler('bad_layers', { doc: { width: 2, height: 2, layers: 'x' } })
  await runHandler('bad_fmt', {
    doc: { width: 2, height: 2, layers: [] },
    options: { format: 'bmp' },
  })
  await runHandler('bad_layer', {
    doc: { width: 2, height: 2, layers: [{ kind: 'fill', position: { x: 0, y: 0 } }] },
  })
  await runHandler(
    'validator_fail',
    { doc: { width: 2, height: 2, layers: [] } },
    {
      validate: () => {
        throw new Error('blocked')
      },
    },
  )

  out.imageCompositor = {
    colors,
    blends,
    lerp: compPkg.lerpRgba({ r: 0, g: 100, b: 200, a: 0 }, { r: 255, g: 200, b: 0, a: 255 }, 0.25),
    flatPx: [...flat.data],
    encoded,
    encodedResized,
    noBondErr,
    badBondErr,
    handlerResults,
  }
}

// 12. @molecule/api-canvas-render
{
  const doc = {
    width: 200,
    height: 100,
    background: '#f8fafc',
    layers: [
      {
        kind: 'rect',
        x: 10,
        y: 12.5,
        width: 80,
        height: 40,
        radius: 6,
        fill: '#3b82f6',
        stroke: '#1e3a8a',
        strokeWidth: 2,
        opacity: 0.9,
      },
      { kind: 'ellipse', x: 100, y: 10, width: 50, height: 30, fill: '#10b981', rotation: 15 },
      { kind: 'line', x1: 0, y1: 0, x2: 200, y2: 100, stroke: '#ef4444', strokeWidth: 1.5 },
      { kind: 'path', d: 'M 10 80 L 50 80 h 20 v -10 H 30 V 90 l 5 5 z', stroke: '#000' },
      {
        kind: 'text',
        x: 20,
        y: 60,
        text: 'Hi <A&B>',
        fontFamily: 'Inter',
        fontSize: 18,
        fontWeight: 'bold',
        italic: true,
        fill: '#111',
        stroke: '#fff',
        strokeWidth: 0.5,
        align: 'center',
        baseline: 'middle',
      },
      {
        kind: 'image',
        x: 5,
        y: 5,
        width: 16,
        height: 12,
        data: 'data:image/png;base64,' + samplePng.toString('base64'),
      },
      {
        kind: 'group',
        x: 5,
        y: 10,
        scaleX: 2,
        scaleY: 0.5,
        children: [{ kind: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#000' }],
      },
    ],
  }
  const svgRes = await canvasPkg.renderCanvasDocument(doc, {
    format: 'svg',
    width: 400,
    height: 200,
  })
  const pdfRes = await canvasPkg.renderCanvasDocument(doc, { format: 'pdf' })

  const spyLog = []
  canvasPkg.setCanvasModule({
    createCanvas(w, h) {
      spyLog.push(['create', w, h])
      const ctx = {
        set fillStyle(v) {
          spyLog.push(['fillStyle', v])
        },
        set strokeStyle(v) {
          spyLog.push(['strokeStyle', v])
        },
        set lineWidth(v) {
          spyLog.push(['lineWidth', v])
        },
        set globalAlpha(v) {
          spyLog.push(['globalAlpha', v])
        },
        set font(v) {
          spyLog.push(['font', v])
        },
        set textAlign(v) {
          spyLog.push(['textAlign', v])
        },
        set textBaseline(v) {
          spyLog.push(['textBaseline', v])
        },
        save() {
          spyLog.push(['save'])
        },
        restore() {
          spyLog.push(['restore'])
        },
        translate(x, y) {
          spyLog.push(['translate', x, y])
        },
        rotate(a) {
          spyLog.push(['rotate', Math.round(a * 1e6) / 1e6])
        },
        scale(x, y) {
          spyLog.push(['scale', x, y])
        },
        beginPath() {
          spyLog.push(['beginPath'])
        },
        closePath() {
          spyLog.push(['closePath'])
        },
        rect(x, y, w, h) {
          spyLog.push(['rect', x, y, w, h])
        },
        moveTo(x, y) {
          spyLog.push(['moveTo', x, y])
        },
        lineTo(x, y) {
          spyLog.push(['lineTo', x, y])
        },
        ellipse(x, y, rx, ry, rot, s, e) {
          spyLog.push(['ellipse', x, y, rx, ry, rot, s, Math.round(e * 1e6) / 1e6])
        },
        fill() {
          spyLog.push(['fill'])
        },
        stroke() {
          spyLog.push(['stroke'])
        },
        fillText(t, x, y) {
          spyLog.push(['fillText', t, x, y])
        },
        strokeText(t, x, y) {
          spyLog.push(['strokeText', t, x, y])
        },
        fillRect(x, y, w, h) {
          spyLog.push(['fillRect', x, y, w, h])
        },
        drawImage(img, x, y, w, h) {
          spyLog.push(['drawImage', typeof img, x, y, w, h])
        },
      }
      return { getContext: () => ctx, toBuffer: () => Buffer.from('PNG') }
    },
    loadImage: async (src) => ({ loaded: typeof src }),
  })
  await canvasPkg.renderPng(doc, { format: 'png', dpi: 2 })
  canvasPkg.setCanvasModule(undefined)

  let limitErr = null
  try {
    await canvasPkg.renderPng(doc, { format: 'png', width: 40000, height: 10 })
  } catch (e) {
    limitErr = e.message
  }
  let badFnameErr = null
  try {
    canvasPkg.createCanvasRenderHandler({ filename: '../evil' })
  } catch (e) {
    badFnameErr = e.message
  }

  const hResults = []
  const runH = async (label, body) => {
    const h = canvasPkg.createCanvasRenderHandler({ filename: 'export' })
    const headers = {}
    let status = null
    let json = null
    let bufLen = null
    await h(
      { body },
      {
        setHeader: (k, v) => {
          headers[k] = v
        },
        setStatus: (s) => {
          status = s
        },
        sendBuffer: (b) => {
          bufLen = b.byteLength
        },
        sendJson: (j) => {
          json = j
        },
      },
    )
    hResults.push({ label, status, headers, json, bufLen })
  }
  await runH('svg_ok', { doc, options: { format: 'svg' } })
  await runH('bad_fmt', { doc, options: { format: 'gif' } })
  await runH('bad_layer', {
    doc: { width: 10, height: 10, layers: [{ kind: 'nope' }] },
    options: { format: 'svg' },
  })

  out.canvasRender = {
    svg: svgRes.buffer.toString('utf8'),
    pdfB64: pdfRes.buffer.toString('base64'),
    spyLog,
    limitErr,
    badFnameErr,
    hResults,
  }
}

// 13. @molecule/api-templating-handlebars
{
  const hp = hbsPkg.createProvider({
    helpers: {
      upper: (s) => String(s).toUpperCase(),
      add: (a, b) => String(Number(a) + Number(b)),
    },
    partials: { badge: '[{{label}}:{{../site}}]' },
  })
  hp.registerHelper('wrap', function (val, opts) {
    return `<${opts.hash.tag}>${opts.fn(val)}</${opts.hash.tag}>`
  })
  hp.registerPartial('card', 'Card({{title}})')
  const cases = [
    ['escape', '{{v}}', { v: '&<>"\'`=' }],
    ['triple', '{{{v}}}|{{&v}}', { v: '<b>ok</b>' }],
    ['no_escape_opt', '{{v}}', { v: '<b>raw</b>' }, { escape: false }],
    ['comment_ws', 'A  {{~! drop ~}}  B {{!-- big --}} C', {}],
    ['escaped_mustache', '\\{{literal}} {{x}}', { x: 1 }],
    [
      'if_else',
      '{{#if a}}A{{else if b}}B{{else}}C{{/if}}|{{#if z includeZero=true}}Z{{/if}}|{{#unless f}}U{{/unless}}',
      { a: false, b: true, z: 0, f: [] },
    ],
    [
      'each_arr',
      '{{#each items}}{{@index}}:{{this}}({{@first}},{{@last}},{{../prefix}}){{else}}none{{/each}}|{{#each empty}}x{{else}}empty{{/each}}',
      { prefix: 'P', items: ['a', 'b'], empty: [] },
    ],
    ['each_obj', '{{#each map}}{{@key}}={{this}};{{/each}}', { map: { x: 1, y: 2 } }],
    ['block_params', '{{#each items as |it idx|}}{{idx}}={{it}};{{/each}}', { items: ['p', 'q'] }],
    [
      'with_block',
      '{{#with user}}{{name}}/{{../role}}{{/with}}|{{#with missing}}x{{else}}no{{/with}}',
      { role: 'admin', user: { name: 'Ada' } },
    ],
    ['helpers_subexpr', '{{upper (add 2 3)}}|{{upper name}}', { name: 'bob' }],
    ['partials', '{{> badge label="ok"}}|{{> card}}', { site: 'mol', title: 'Hi' }],
    [
      'local_override',
      '{{shout name}}|{{> localP}}',
      { name: 'hi' },
      { helpers: { shout: (s) => s + '!' }, partials: { localP: 'LOC' } },
    ],
    ['lookup', '{{lookup arr 1}}-{{lookup obj "k"}}', { arr: ['x', 'y'], obj: { k: 'v' } }],
  ]
  const rendered = []
  for (const [label, tmpl, data, opts] of cases) {
    rendered.push([label, await hp.render(tmpl, data, opts)])
  }
  const compiled = await hp.compile('Hello {{name}}!')
  const compOut = [
    compiled.id.startsWith('hbs-'),
    await hp.renderCompiled(compiled, { name: 'World' }),
  ]
  const noEscProv = hbsPkg.createProvider({ escape: false })
  const noEscOut = await noEscProv.render('{{html}}', { html: '<em>x</em>' })
  out.templatingHandlebars = { rendered, compOut, noEscOut }
}

// 14. @molecule/api-templating-mjml
{
  const mp = mjmlPkg.createProvider({
    helpers: { upper: (s) => String(s).toUpperCase() },
    partials: { footer: '<mj-text>Footer {{year}}</mj-text>' },
  })
  const tmpl =
    '<mjml><mj-head><mj-title>{{title}}</mj-title><mj-preview>Prev</mj-preview></mj-head><mj-body background-color="#f0f0f0"><mj-section><mj-column><mj-text>Hello {{upper name}}</mj-text><mj-button href="https://example.com">Go</mj-button><mj-divider/>{{> footer}}</mj-column></mj-section></mj-body></mjml>'
  const html = await mp.render(tmpl, { title: 'Welcome', name: 'Alice', year: 2026 })
  const compiled = await mp.compile(tmpl)
  const compHtml = await mp.renderCompiled(compiled, { title: 'Hi', name: 'Bob', year: 2026 })

  const strictMp = mjmlPkg.createProvider({ validationLevel: 'strict' })
  const badMjml = '<mjml><mj-body><mj-text>Not inside section</mj-text></mj-body></mjml>'
  let strictErr = null
  try {
    await strictMp.render(badMjml, {})
  } catch (e) {
    strictErr = e.message
  }
  const badCompiled = await strictMp.compile(badMjml)
  const strictCompOk = (await strictMp.renderCompiled(badCompiled, {})).includes(
    'Not inside section',
  )
  out.templatingMjml = {
    hasDoctype: html.toLowerCase().startsWith('<!doctype html>'),
    hasTitle: html.includes('<title>Welcome</title>'),
    hasText: html.includes('Hello ALICE'),
    hasBtn: html.includes('https://example.com') && html.includes('Go'),
    hasFooter: html.includes('Footer 2026'),
    compIdPrefix: compiled.id.startsWith('mjml-'),
    compHasText: compHtml.includes('Hello BOB'),
    strictErrored: strictErr !== null && strictErr.includes('mj-text'),
    strictCompOk,
  }
}

// 15. @molecule/api-web-content-readability
{
  const rp = readPkg.createProvider()
  const articleHtml = `<!doctype html><html><head><title>Deep Dive</title><meta name="description" content="A clear summary."></head><body><nav><a href="/home">Home</a></nav><article><h1>Deep Dive</h1><p>This is a detailed opening paragraph about modern systems engineering, distributed storage, and careful architecture design that carries enough words for readability scoring.</p><p>Here is a second substantive paragraph with <strong>bold terms</strong>, a <a href="/docs/guide">helpful guide</a>, and inline <code>code()</code> so markdown conversion is exercised properly.</p><p>Finally, a third concluding paragraph explaining why clean extraction matters for downstream tooling and search indexing.</p></article><footer><a href="https://example.com/about">About</a><a href="mailto:test@example.com">Email</a></footer></body></html>`
  const exMd = await rp.extract(
    { html: articleHtml, baseUrl: 'https://example.com/blog/post' },
    { format: 'markdown', includeLinks: true },
  )
  const exTxt = await rp.extract(
    { html: articleHtml, baseUrl: 'https://example.com/blog/post' },
    { format: 'text' },
  )
  const exFrag = await rp.extract({ html: '<div>Short fragment words</div>' })
  const exTrunc = readPkg.extractReadable(articleHtml, { maxContentChars: 20 })

  const errs = []
  for (const [label, fn] of [
    ['both', () => rp.extract({ url: 'https://example.com', html: '<p>x</p>' })],
    ['neither', () => rp.extract({})],
    ['empty_html', () => rp.extract({ html: '' })],
    ['bad_url', () => rp.fetch({ url: 'ftp://example.com' })],
    ['bad_base', () => rp.extract({ html: '<p>x</p>', baseUrl: 'not-a-url' })],
    ['browser_mode', () => rp.extract({ html: '<p>x</p>' }, { mode: 'browser' })],
    ['bad_format', () => rp.extract({ html: '<p>x</p>' }, { format: 'html' })],
    ['bad_links', () => rp.extract({ html: '<p>x</p>' }, { includeLinks: 'yes' })],
    ['bad_settle', () => rp.extract({ html: '<p>x</p>' }, { settleMs: 9999 })],
    ['pos_settle', () => rp.extract({ html: '<p>x</p>' }, { settleMs: 100 })],
    ['private_ip', () => rp.fetch({ url: 'http://127.0.0.1/secret' })],
  ]) {
    try {
      await fn()
    } catch (e) {
      errs.push([label, e.message])
    }
  }

  // Local HTTP redirect + body-cap test
  const server = http.createServer((req, res) => {
    if (req.url === '/old') {
      res.writeHead(302, { location: '/new' })
      res.end()
    } else if (req.url === '/huge') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('x'.repeat(2048))
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(articleHtml)
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  let fetched = null
  let hugeErr = null
  try {
    const privRp = readPkg.createProvider({
      allowPrivateNetworks: true,
      maxFetchBytes: 1024 * 1024,
    })
    const f = await privRp.fetch({ url: `http://127.0.0.1:${port}/old` }, { format: 'text' })
    fetched = {
      statusCode: f.statusCode,
      contentType: f.contentType,
      finalPath: new URL(f.finalUrl).pathname,
      title: f.title,
      bytes: f.bytes,
    }
    const smallRp = readPkg.createProvider({ allowPrivateNetworks: true, maxFetchBytes: 1024 })
    try {
      await smallRp.fetch({ url: `http://127.0.0.1:${port}/huge` })
    } catch (e) {
      hugeErr = e.message
    }
  } finally {
    server.close()
  }

  out.webContentReadability = {
    limits: readPkg.WEB_CONTENT_LIMITS,
    fetchLimits: readPkg.FETCH_LIMITS,
    exMd: {
      url: exMd.url,
      title: exMd.title,
      description: exMd.description,
      format: exMd.format,
      links: exMd.links,
      truncated: exMd.truncated,
      bytes: exMd.bytes,
      hasStrong: exMd.content.includes('**bold terms**'),
      hasCode: exMd.content.includes('`code()`'),
    },
    exTxt: {
      title: exTxt.title,
      format: exTxt.format,
      hasText: exTxt.content.includes('detailed opening paragraph'),
    },
    exFrag: { content: exFrag.content, truncated: exFrag.truncated },
    exTrunc: { len: exTrunc.content.length, truncated: exTrunc.truncated },
    errs,
    fetched,
    hugeErr,
  }
}

// 16. @molecule/api-media-streaming-hls
{
  const segs = [
    { index: 0, duration: 6, uri: '/s1/seg-000.ts' },
    { index: 1, duration: 4.5, uri: '/s1/seg-001.ts' },
  ]
  const mediaM3u8 = hlsPkg.generateMediaPlaylist(segs, {
    version: 3,
    targetDuration: 6,
    mediaSequence: 2,
    playlistType: 'event',
  })
  const mediaDefault = hlsPkg.generateMediaPlaylist(segs)
  const masterM3u8 = hlsPkg.generateMasterPlaylist([
    { profile: '720p', uri: '/s1/720p/index.m3u8', width: 1280, height: 720, bitrate: 2500000 },
    { profile: '480p', uri: '/s1/480p/index.m3u8', width: 854, height: 480, bitrate: 1000000 },
  ])

  const valErrs = []
  for (const [label, fn] of [
    ['empty_comp', () => hlsPkg.assertSafePathComponent('', 'stream id')],
    ['dotdot_comp', () => hlsPkg.assertSafePathComponent('..', 'stream id')],
    ['slash_comp', () => hlsPkg.assertSafePathComponent('a/b', 'profile name')],
    ['neg_idx', () => hlsPkg.assertSegmentIndex(-1)],
    ['float_idx', () => hlsPkg.assertSegmentIndex(1.5)],
    ['escape_base', () => hlsPkg.resolveWithinBase('/tmp/base', '..', 'etc')],
  ]) {
    try {
      fn()
    } catch (e) {
      valErrs.push([label, e.message])
    }
  }

  const workDir = mkdtempSync(join(tmpdir(), 'hls-ref-'))
  try {
    const fakeBin = join(workDir, 'fake-ffmpeg.sh')
    const argsLog = join(workDir, 'args.log')
    writeFileSync(
      fakeBin,
      `#!/bin/sh
echo "$@" >> "${argsLog}"
# Last argument is index.m3u8 path; write two dummy segments beside it
last=""
for a in "$@"; do last="$a"; done
dir=$(dirname "$last")
printf "SEG0" > "$dir/seg-000.ts"
printf "SEG1" > "$dir/seg-001.ts"
printf "#EXTM3U\\n" > "$last"
`,
    )
    chmodSync(fakeBin, 0o755)
    const hp = hlsPkg.createProvider({
      ffmpegPath: fakeBin,
      outputBasePath: workDir,
      segmentDuration: 5,
      hlsVersion: 4,
    })
    const manifest = await hp.createStream(Buffer.from('fake-mp4'))
    const seg0 = (await hp.getSegment(manifest.id, 0)).toString()
    const hp2 = hlsPkg.createProvider({ ffmpegPath: fakeBin, outputBasePath: workDir })
    const seg1Disk = (await hp2.getSegment(manifest.id, 1)).toString()
    const trans = await hp.transcode(Buffer.from('fake-mp4'), [
      {
        name: '720p',
        width: 1280,
        height: 720,
        videoBitrate: 2500000,
        audioBitrate: 128000,
        codec: 'h264',
      },
    ])
    const masterDisk = readFileSync(join(workDir, trans.id, 'master.m3u8'), 'utf8')
    const ssrfErrs = []
    for (const bad of ['http://169.254.169.254/meta', 'http:evil/x', 'relative/file.mp4']) {
      try {
        await hp.createStream(bad)
      } catch (e) {
        ssrfErrs.push([bad, e.message])
      }
    }
    const loggedArgs = readFileSync(argsLog, 'utf8').trim().split('\n')
    out.mediaStreamingHls = {
      mediaM3u8,
      mediaDefault,
      masterM3u8,
      valErrs,
      manifestMeta: {
        protocol: manifest.protocol,
        duration: manifest.duration,
        segCount: manifest.segments.length,
      },
      seg0,
      seg1Disk,
      transVariants: trans.variants.map((v) => ({
        profile: v.profile,
        width: v.width,
        height: v.height,
        bitrate: v.bitrate,
      })),
      masterHas720: masterDisk.includes('RESOLUTION=1280x720,NAME="720p"'),
      ssrfErrs,
      usesWhitelist: loggedArgs.every((line) =>
        line.startsWith('-protocol_whitelist file,crypto -i '),
      ),
      usesLibx264: loggedArgs[1].includes(
        '-c:v libx264 -b:v 2500000 -c:a aac -b:a 128000 -vf scale=1280:720',
      ),
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

console.log(JSON.stringify(out))
