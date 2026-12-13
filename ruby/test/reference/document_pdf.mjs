import http from 'node:http'
import { registerHooks } from 'node:module'

const mockPuppeteerSrc = `
export default {
  async launch(opts) {
    ;(globalThis.__pupLog ??= []).push(['launch', opts])
    const browser = {
      connected: true,
      async newPage() {
        const listeners = []
        const page = {
          setDefaultTimeout(ms) { globalThis.__pupLog.push(['timeout', ms]) },
          async setViewport(vp) { globalThis.__pupLog.push(['viewport', vp]) },
          async setRequestInterception(v) { globalThis.__pupLog.push(['intercept', v]) },
          on(ev, fn) { if (ev === 'request') listeners.push(fn) },
          off(ev, fn) {
            const i = listeners.indexOf(fn)
            if (i >= 0) listeners.splice(i, 1)
          },
          async goto(url, o) {
            globalThis.__pupLog.push(['goto', url, o])
            await globalThis.__fireRequests?.(listeners)
          },
          async setContent(html, o) {
            globalThis.__pupLog.push(['setContent', html, o])
            await globalThis.__fireRequests?.(listeners)
          },
          async evaluate() { return globalThis.__scrollHeight ?? 800 },
          async pdf(o) {
            globalThis.__pupLog.push(['pdf', o])
            return Buffer.from('%PDF-1.4 mock')
          },
          async screenshot(o) {
            globalThis.__pupLog.push(['screenshot', o])
            return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
          },
          async close() { globalThis.__pupLog.push(['pageClose']) },
        }
        return page
      },
      async close() {
        browser.connected = false
        globalThis.__pupLog.push(['browserClose'])
      },
    }
    return browser
  },
}
`

const mockTesseractSrc = `
export async function createWorker(lang, oem, opts) {
  ;(globalThis.__tessLog ??= []).push(['create', lang, oem, opts])
  if (globalThis.__tessFailOnce && lang === 'fail_once') {
    globalThis.__tessFailOnce = false
    throw new Error('transient download failure')
  }
  return {
    async recognize(buf) {
      globalThis.__tessLog.push(['recognize', lang, buf.length])
      if (lang === 'no_conf') return { data: { text: 'plain' } }
      return { data: { text: 'hello ' + lang, confidence: 87.5 } }
    },
    async terminate() {
      globalThis.__tessLog.push(['terminate', lang])
      if (lang === 'bad_term') throw new Error('already dead')
    },
  }
}
`

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'puppeteer') return { url: 'virtual:mock-puppeteer', shortCircuit: true }
    if (specifier === 'tesseract.js') return { url: 'virtual:mock-tesseract', shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'virtual:mock-puppeteer') {
      return { format: 'module', shortCircuit: true, source: mockPuppeteerSrc }
    }
    if (url === 'virtual:mock-tesseract') {
      return { format: 'module', shortCircuit: true, source: mockTesseractSrc }
    }
    return next(url, context)
  },
})

const { bond, reset } = await import('@molecule/api-bond')
const pdfMol = await import('@molecule/api-pdf-molecule')
const pdfKit = await import('@molecule/api-pdf-pdfkit')
const pdfPup = await import('@molecule/api-pdf-puppeteer')
const shotPup = await import('@molecule/api-screenshots-puppeteer')
const docPdfjs = await import('@molecule/api-document-text-pdfjs')
const teleocr = await import('@molecule/api-ocr-teleocr')
const tesseract = await import('@molecule/api-ocr-tesseract')
const textract = await import('@molecule/api-ocr-textract')

const out = {}

// Generate real reference PDFs with pdfkit & pdf-lib
const pk = pdfKit.createProvider({ defaultFont: 'Helvetica', defaultFontSize: 12 })
const samplePdf1 = await pk.fromHTML(
  '<h1>Invoice #1</h1><p>Hello <b>World</b> &amp; friends</p><ul><li>One</li><li>Two</li></ul>',
)
const samplePdf2 = await pk.fromTemplate('<p>Hi {{user.name}} &lt;ok&gt;</p>', {
  user: { name: '<Alice>' },
})
const mergedPdf = await pk.merge([samplePdf1, samplePdf2])
const watermarkedPdf = await pk.addWatermark(samplePdf1, 'CONFIDENTIAL', {
  fontSize: 36,
  rotation: -30,
  opacity: 0.25,
  color: '#ff0000',
})

// 1. @molecule/api-pdf-molecule
{
  const urlErrors = []
  for (const url of ['not-a-url', 'http://example.com/api', 'ftp://example.com']) {
    try {
      pdfMol.createProvider({ apiKey: 'k', servicesUrl: url })
      urlErrors.push([url, null])
    } catch (e) {
      urlErrors.push([url, e.message])
    }
  }
  const okUrls = []
  for (const url of [
    'https://api.molecule.dev/api/v1/services/',
    'http://localhost:4000/',
    'http://127.0.0.1:4000',
    'http://10.0.0.5:4000',
    'http://172.16.0.1:4000',
    'http://192.168.1.5:4000',
    'http://host.docker.internal:4000',
  ]) {
    pdfMol.createProvider({ apiKey: 'k', servicesUrl: url })
    okUrls.push(url)
  }

  const calls = []
  const origFetch = globalThis.fetch
  const mkFetch = (replies) => {
    let i = 0
    return async (url, init) => {
      calls.push({
        url,
        method: init.method,
        auth: init.headers.authorization,
        body: JSON.parse(init.body),
      })
      const r = replies[i++]
      return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), {
        status: r.status,
      })
    }
  }
  const b64 = samplePdf1.toString('base64')
  globalThis.fetch = mkFetch([
    {
      status: 200,
      body: { data: b64, mimeType: 'application/pdf', pageCount: 1, bytes: samplePdf1.length },
    },
    {
      status: 200,
      body: { data: b64, mimeType: 'application/pdf', pageCount: 2, bytes: samplePdf1.length },
    },
    {
      status: 200,
      body: { data: b64, mimeType: 'application/pdf', pageCount: 1, bytes: samplePdf1.length },
    },
    { status: 401, body: { error: 'bad key', errorKey: 'auth.bad' } },
    { status: 402, body: { error: 'quota' } },
    { status: 413, body: { error: 'huge' } },
    { status: 429, body: { error: 'slow' } },
    { status: 503, body: { error: 'paused' } },
    { status: 502, body: 'not json' },
  ])
  const p = pdfMol.createProvider({ apiKey: 'mk_test', servicesUrl: 'https://api.test/v1/' })
  const fromHtmlBuf = await p.fromHTML('<p>Hi</p>', { format: 'A4' })
  const mergedBuf = await p.merge([samplePdf1, samplePdf2])
  const wmBuf = await p.addWatermark(samplePdf1, 'DRAFT', { opacity: 0.2 })
  const httpErrors = []
  for (let k = 0; k < 6; k++) {
    try {
      await p.fromHTML('<p>Err</p>')
    } catch (e) {
      httpErrors.push({ message: e.message, status: e.status, errorKey: e.errorKey ?? null })
    }
  }
  globalThis.fetch = origFetch

  const validationErrors = []
  const capture = async (label, fn) => {
    try {
      await fn()
      validationErrors.push([label, null])
    } catch (e) {
      validationErrors.push([
        label,
        { message: e.message, status: e.status, errorKey: e.errorKey ?? null },
      ])
    }
  }
  await capture('empty_html', () => p.fromHTML(''))
  await capture('from_template', () => p.fromTemplate('<p>{{a}}</p>', { a: 1 }))
  await capture('empty_merge', () => p.merge([]))
  await capture('too_many_merge', () => p.merge(Array(21).fill(samplePdf1)))
  await capture('empty_merge_entry', () => p.merge([Buffer.alloc(0)]))
  await capture('empty_wm_pdf', () => p.addWatermark(Buffer.alloc(0), 'X'))
  await capture('blank_wm_text', () => p.addWatermark(samplePdf1, '   '))
  await capture('long_wm_text', () => p.addWatermark(samplePdf1, 'a'.repeat(201)))
  const noKey = pdfMol.createProvider({ apiKey: '', servicesUrl: 'https://api.test/v1' })
  await capture('no_key', () => noKey.fromHTML('<p>x</p>'))

  const localMeta = await p.getMetadata(samplePdf1)
  out.pdfMolecule = {
    defaultUrl: pdfMol.DEFAULT_SERVICES_URL,
    limits: pdfMol.PDF_SERVICE_LIMITS,
    urlErrors,
    okUrls,
    calls,
    fromHtmlLen: fromHtmlBuf.length,
    mergedLen: mergedBuf.length,
    wmLen: wmBuf.length,
    httpErrors,
    validationErrors,
    localPageCount: await p.getPageCount(mergedPdf),
    localMeta: {
      pageCount: localMeta.pageCount,
      creator: localMeta.creator,
      hasDate: localMeta.creationDate instanceof Date,
    },
  }
}

// 2. @molecule/api-pdf-pdfkit
{
  const custom = pdfKit.createProvider({
    defaultFont: 'Times-Roman',
    defaultFontSize: 14,
    lineHeight: 1.5,
    templateOpenDelimiter: '<%',
    templateCloseDelimiter: '%>',
  })
  const customBuf = await custom.fromTemplate(
    '<h2>Hello <% name %></h2><hr/><ol><li>A</li><li>B</li></ol>',
    { name: 'Bob & Co' },
    {
      format: 'Letter',
      landscape: true,
      margin: { top: '1in', bottom: '1cm', left: '10mm', right: '20px' },
    },
  )
  const meta1 = await pk.getMetadata(samplePdf1)
  out.pdfPdfkit = {
    pdf1B64: samplePdf1.toString('base64'),
    pdf2B64: samplePdf2.toString('base64'),
    mergedB64: mergedPdf.toString('base64'),
    watermarkedB64: watermarkedPdf.toString('base64'),
    pageCount1: await pk.getPageCount(samplePdf1),
    pageCountMerged: await pk.getPageCount(mergedPdf),
    pageCountWm: await pk.getPageCount(watermarkedPdf),
    pageCountCustom: await custom.getPageCount(customBuf),
    meta1: {
      pageCount: meta1.pageCount,
      creator: meta1.creator,
      hasDate: meta1.creationDate instanceof Date,
    },
  }
}

// 3. @molecule/api-pdf-puppeteer
{
  globalThis.__pupLog = []
  const reqResults = []
  globalThis.__fireRequests = async (listeners) => {
    for (const url of [
      'data:text/plain,ok',
      'blob:https://example.com/1',
      'about:blank',
      'http://127.0.0.1/secret',
      'file:///etc/passwd',
    ]) {
      let action = null
      const req = {
        url: () => url,
        async continue() {
          action = 'continue'
        },
        async abort(reason) {
          action = 'abort:' + reason
        },
      }
      for (const fn of listeners) fn(req)
      await new Promise((r) => setTimeout(r, 10))
      reqResults.push([url, action])
    }
  }
  const p1 = pdfPup.createProvider({ timeout: 5000, reuseBrowser: true })
  await p1.fromHTML('<b>Hi</b>', {
    format: 'Letter',
    landscape: true,
    margin: { top: '10mm' },
    headerTemplate: '<span>H</span>',
    printBackground: true,
    scale: 0.9,
  })
  await p1.fromTemplate('<p>{{x}}</p>', { x: '<img src=x>' })
  const p2 = pdfPup.createProvider({ reuseBrowser: false, allowPrivateNetworks: true })
  await p2.fromHTML('<p>Priv</p>')
  globalThis.__fireRequests = null

  const pngs = await p1.toImages(mergedPdf, { dpi: 72, format: 'png', pages: [2, 99, 1] })
  const jpegs = await p1.toImages(samplePdf1, { dpi: 72, format: 'jpeg', quality: 75 })
  const rasterErrors = []
  for (const [label, opts] of [
    ['low_dpi', { dpi: 0 }],
    ['high_dpi', { dpi: 1201 }],
    ['bad_q', { format: 'jpeg', quality: 101 }],
  ]) {
    try {
      await p1.toImages(samplePdf1, opts)
    } catch (e) {
      rasterErrors.push([label, e.message])
    }
  }
  out.pdfPuppeteer = {
    log: globalThis.__pupLog,
    reqResults,
    pngCount: pngs.length,
    pngDims: pngs.map((b) => shotPup.imageDimensions(b)),
    jpegCount: jpegs.length,
    jpegDims: jpegs.map((b) => shotPup.imageDimensions(b)),
    rasterErrors,
    mergedPages: await p1.getPageCount(await p1.merge([samplePdf1, samplePdf2])),
  }
}

// 4. @molecule/api-screenshots-puppeteer
{
  globalThis.__pupLog = []
  const sp = shotPup.createProvider({
    timeout: 4000,
    reuseBrowser: false,
    allowPrivateNetworks: true,
  })
  globalThis.__scrollHeight = 1500
  await sp.capture(
    { html: '<h1>Shot</h1>' },
    { width: 800, height: 600, fullPage: true, format: 'jpeg', quality: 70 },
  )
  await sp.capture(
    { url: 'http://127.0.0.1:8080/page' },
    { width: 640, height: 480, scale: 2, format: 'png' },
  )

  const strictSp = shotPup.createProvider({ timeout: 4000 })
  const errs = []
  const tryCap = async (label, prov, src, opts) => {
    try {
      await prov.capture(src, opts)
      errs.push([label, null])
    } catch (e) {
      errs.push([label, e.message])
    }
  }
  await tryCap('both', strictSp, { url: 'https://example.com', html: '<p>x</p>' })
  await tryCap('neither', strictSp, {})
  await tryCap('empty_html', strictSp, { html: '' })
  await tryCap('bad_url', strictSp, { url: 'ftp://example.com' })
  await tryCap('bad_width', strictSp, { html: '<p>x</p>' }, { width: 10 })
  await tryCap('bad_height', strictSp, { html: '<p>x</p>' }, { height: 5000 })
  await tryCap('bad_scale', strictSp, { html: '<p>x</p>' }, { scale: 4 })
  await tryCap('bad_format', strictSp, { html: '<p>x</p>' }, { format: 'gif' })
  await tryCap('bad_quality', strictSp, { html: '<p>x</p>' }, { quality: 0 })
  await tryCap('bad_fullpage', strictSp, { html: '<p>x</p>' }, { fullPage: 'yes' })
  await tryCap('bad_delay', strictSp, { html: '<p>x</p>' }, { delayMs: 6000 })
  await tryCap('budget', strictSp, { html: '<p>x</p>' }, { width: 3840, height: 3840, scale: 3 })
  await tryCap('private_url', strictSp, { url: 'http://127.0.0.1/admin' })
  globalThis.__scrollHeight = 25000
  await tryCap(
    'fullpage_budget',
    sp,
    { html: '<p>tall</p>' },
    { width: 2000, height: 800, scale: 2, fullPage: true },
  )
  globalThis.__scrollHeight = 800

  const samplePng = (
    await pdfPup.createProvider().toImages(samplePdf1, { dpi: 72, format: 'png' })
  )[0]
  const sampleJpg = (
    await pdfPup.createProvider().toImages(samplePdf1, { dpi: 72, format: 'jpeg' })
  )[0]
  out.screenshotsPuppeteer = {
    limits: shotPup.SCREENSHOT_LIMITS,
    log: globalThis.__pupLog,
    errs,
    dimsPng: shotPup.imageDimensions(samplePng),
    dimsJpg: shotPup.imageDimensions(sampleJpg),
    dimsBad: shotPup.imageDimensions(Buffer.from('not an image')) ?? null,
    samplePngB64: samplePng.toString('base64'),
    sampleJpgB64: sampleJpg.toString('base64'),
  }
}

// 5. @molecule/api-document-text-pdfjs
{
  const dp = docPdfjs.createProvider()
  const r1 = await dp.extract({ data: samplePdf1 })
  const rMerged = await dp.extract({ data: mergedPdf })
  const rMax1 = await dp.extract({ data: mergedPdf }, { maxPages: 1 })
  const rNoPages = await dp.extract({ data: mergedPdf }, { includePages: false })
  const dpShort = docPdfjs.createProvider({ maxTextChars: 10 })
  const rTrunc = await dpShort.extract({ data: samplePdf1 })
  const errs = []
  for (const [label, fn] of [
    ['empty_data', () => dp.extract({ data: new Uint8Array(0) })],
    ['empty_pw', () => dp.extract({ data: samplePdf1, password: '' })],
    ['long_pw', () => dp.extract({ data: samplePdf1, password: 'x'.repeat(257) })],
    ['bad_max_pages', () => dp.extract({ data: samplePdf1 }, { maxPages: 0 })],
    ['bad_include', () => dp.extract({ data: samplePdf1 }, { includePages: 'yes' })],
  ]) {
    try {
      await fn()
    } catch (e) {
      errs.push([label, e.message])
    }
  }
  out.documentTextPdfjs = {
    limits: docPdfjs.DOCUMENT_TEXT_LIMITS,
    r1,
    rMerged,
    rMax1,
    rNoPages,
    rTrunc,
    errs,
  }
}

// 6. @molecule/api-ocr-teleocr
{
  const aiCalls = []
  const mkAi = (events) => ({
    name: 'mock-ai',
    async *chat(params) {
      aiCalls.push(params)
      for (const ev of events) yield ev
    },
  })
  const p = teleocr.createProvider({
    ai: mkAi([
      { type: 'text', content: '  Hello ' },
      { type: 'text', content: 'TeleOCR  ' },
      { type: 'done', usage: { inputTokens: 10, outputTokens: 12 } },
    ]),
  })
  const res = await p.recognize({ data: Buffer.from('img-bytes'), mimeType: 'image/png' })

  const pTrunc = teleocr.createProvider({
    ai: mkAi([
      { type: 'text', content: 'partial ' },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 5 } },
    ]),
    maxOutputTokens: 5,
    model: 'custom/tele',
  })
  let truncErr = null
  try {
    await pTrunc.recognize({ data: Buffer.from('x'), mimeType: 'image/jpeg' })
  } catch (e) {
    truncErr = {
      name: e.name,
      message: e.message,
      partialText: e.partialText,
      maxOutputTokens: e.maxOutputTokens,
    }
  }

  const pErr = teleocr.createProvider({
    ai: mkAi([{ type: 'error', message: 'OOM', errorKey: 'ai.oom' }]),
  })
  let modelErr = null
  try {
    await pErr.recognize({ data: Buffer.from('x'), mimeType: 'image/png' })
  } catch (e) {
    modelErr = { message: e.message, errorKey: e.errorKey }
  }

  const otslCases = [
    '<fcel>A & B<fcel>C<nl><fcel>1<lcel><nl>',
    '<fcel>Top<fcel>R1<nl><ucel><fcel>R2<nl>',
    '<fcel>Big<lcel><nl><ucel><xcel><nl>',
    '<fcel>X<ecel><nl>',
    '<table><tr><td>raw</td></tr></table>',
    'no tokens here',
  ].map((s) => [s, teleocr.convertOtslToHtml(s)])

  const formulaCases = ['\\[E = mc^2\\]', '$$a+b$$', '$x$', 'x^2 + y^2'].map((s) => [
    s,
    teleocr.formatFormula(s),
  ])

  out.ocrTeleocr = {
    defaults: {
      model: teleocr.DEFAULT_TELEOCR_MODEL,
      maxTokens: teleocr.DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
      system: teleocr.TELEOCR_SYSTEM_PROMPT,
      prompts: teleocr.TELEOCR_PROMPTS,
      layoutSize: teleocr.TELEOCR_LAYOUT_IMAGE_SIZE,
      otslTokens: teleocr.OTSL_TOKENS,
    },
    aiCalls,
    res,
    truncErr,
    modelErr,
    otslCases,
    formulaCases,
  }
}

// 7. @molecule/api-ocr-tesseract
{
  globalThis.__tessLog = []
  globalThis.__tessFailOnce = true
  const tp = tesseract.createProvider({
    language: 'eng',
    langPath: '/tess',
    cachePath: '/cache',
    gzip: false,
  })
  const r1 = await tp.recognize({ data: Buffer.from('abc'), mimeType: 'image/png' })
  const r2 = await tp.recognize({ data: Buffer.from('defg'), mimeType: 'image/png' })
  const r3 = await tp.recognize(
    { data: Buffer.from('hi'), mimeType: 'image/png' },
    { language: 'no_conf' },
  )
  let retryErr = null
  try {
    await tp.recognize({ data: Buffer.from('x'), mimeType: 'image/png' }, { language: 'fail_once' })
  } catch (e) {
    retryErr = e.message
  }
  const rRetry = await tp.recognize(
    { data: Buffer.from('x'), mimeType: 'image/png' },
    { language: 'fail_once' },
  )
  await tp.recognize({ data: Buffer.from('x'), mimeType: 'image/png' }, { language: 'bad_term' })
  await tp.dispose()

  const badLangs = []
  for (const lang of ['', '../eng', 'eng/deu', 'eng;id', 'eng deu']) {
    try {
      await tp.recognize({ data: Buffer.from('x'), mimeType: 'image/png' }, { language: lang })
    } catch (e) {
      badLangs.push([lang, e.message])
    }
  }
  out.ocrTesseract = { log: globalThis.__tessLog, r1, r2, r3, retryErr, rRetry, badLangs }
}

// 8. @molecule/api-ocr-textract
{
  const wireCalls = []
  const tracked = []
  reset()
  bond('analytics', {
    track: async (ev) => {
      tracked.push(ev)
    },
    identify: async () => {},
    page: async () => {},
  })
  bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
    })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      wireCalls.push({
        target: req.headers['x-amz-target'],
        contentType: req.headers['content-type'],
        signed: String(req.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256 '),
        body,
      })
      if (wireCalls.length === 1) {
        res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' })
        res.end(
          JSON.stringify({
            Blocks: [
              { BlockType: 'PAGE', Text: 'ignored' },
              { BlockType: 'LINE', Text: 'Line One', Confidence: 99.0 },
              { BlockType: 'WORD', Text: 'Line' },
              { BlockType: 'LINE', Text: 'Line Two', Confidence: 91.0 },
            ],
          }),
        )
      } else if (wireCalls.length === 2) {
        res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' })
        res.end(JSON.stringify({ Blocks: [{ BlockType: 'LINE', Text: 'NoConf' }] }))
      } else {
        res.writeHead(400, { 'content-type': 'application/x-amz-json-1.1' })
        res.end(JSON.stringify({ __type: 'InvalidParameterException', message: 'Bad image' }))
      }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  try {
    const tx = textract.createProvider({
      region: 'us-west-2',
      endpoint: `http://127.0.0.1:${port}`,
      credentials: {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      },
    })
    const ok1 = await tx.recognize({ data: Buffer.from('pngbytes'), mimeType: 'image/png' })
    const ok2 = await tx.recognize({ data: Buffer.from('jpgbytes'), mimeType: 'image/jpg' })
    let failErr = null
    try {
      await tx.recognize({ data: Buffer.from('bad'), mimeType: 'image/jpeg' })
    } catch (e) {
      failErr = e.message
    }
    const validationErrs = []
    for (const [label, inp] of [
      ['bad_mime', { data: Buffer.from('x'), mimeType: 'image/webp' }],
      ['oversize', { data: Buffer.alloc(5 * 1024 * 1024 + 1024 * 512), mimeType: 'image/png' }],
    ]) {
      try {
        await tx.recognize(inp)
      } catch (e) {
        validationErrs.push([label, e.message])
      }
    }
    const regions = [textract.resolveRegion({ region: 'eu-west-1' }), textract.resolveRegion({})]
    out.ocrTextract = {
      wireCalls,
      ok1,
      ok2,
      failErr,
      validationErrs,
      trackedCount: tracked.length,
      regions,
    }
  } finally {
    server.close()
  }
}

console.log(JSON.stringify(out))
