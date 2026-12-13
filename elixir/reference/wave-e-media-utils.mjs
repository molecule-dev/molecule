import { generateKeyPairSync } from 'node:crypto'

import * as pdfjs from '@molecule/api-document-text-pdfjs'
import * as imgJimp from '@molecule/api-image-jimp'
import * as imgSharp from '@molecule/api-image-sharp'
import * as hls from '@molecule/api-media-streaming-hls'
import * as pdfPdfkit from '@molecule/api-pdf-pdfkit'
import * as pdfPupp from '@molecule/api-pdf-puppeteer'
import * as shotPupp from '@molecule/api-screenshots-puppeteer'
import * as tplHbs from '@molecule/api-templating-handlebars'
import * as tplMjml from '@molecule/api-templating-mjml'
import * as webRead from '@molecule/api-web-content-readability'
import * as audioRender from '@molecule/api-audio-render'
import * as canvasRender from '@molecule/api-canvas-render'
import * as dbRemote from '@molecule/api-database-remote'
import * as exportPptx from '@molecule/api-export-pptx'
import * as formula from '@molecule/api-formula-engine'
import * as gitWs from '@molecule/api-git-workspace'
import * as imgComp from '@molecule/api-image-compositor'
import * as imap from '@molecule/api-imap'
import * as linkPrev from '@molecule/api-link-preview'
import * as oembedPkg from '@molecule/api-oembed'
import * as openapi from '@molecule/api-openapi'
import * as videoRender from '@molecule/api-video-render'
import * as walletPass from '@molecule/api-wallet-pass'

const catchMsg = async (fn) => {
  try {
    await fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

const out = {}

// 1-10. Media, Doc, Image, PDF, Screenshots, Templating, Web Content bonds
{
  const pdfEmptyErr = await catchMsg(() => pdfjs.provider.extract({ data: new Uint8Array(0) }))
  const pdfMaxErr = await catchMsg(() =>
    pdfjs.provider.extract({ data: new Uint8Array([37, 80, 68, 70]) }, { maxPages: 0 }),
  )

  const jimpFmts = [...imgJimp.getSupportedFormats()]
  const jimpWebpErr = await catchMsg(() => imgJimp.provider.convert(Buffer.from([1, 2, 3]), 'webp'))
  const sharpHasCreate = typeof imgSharp.createProvider === 'function'

  const m3u8 = hls.generateMediaPlaylist(
    [
      { index: 0, duration: 6, uri: '/s1/seg-000.ts' },
      { index: 1, duration: 4.5, uri: '/s1/seg-001.ts' },
    ],
    { version: 3, playlistType: 'vod', mediaSequence: 0 },
  )
  const master = hls.generateMasterPlaylist([
    { profile: '720p', uri: '/s1/720p/index.m3u8', width: 1280, height: 720, bitrate: 2800000 },
  ])
  const hlsBadComp = await catchMsg(() => hls.assertSafePathComponent('../bad', 'stream id'))
  const hlsBadIdx = await catchMsg(() => hls.assertSegmentIndex(-1))

  const pdfBuf = await pdfPdfkit.provider.fromTemplate('<h1>Hello {{user.name}}</h1>', {
    user: { name: 'Ada <3>' },
  })
  const pdfPages = await pdfPdfkit.provider.getPageCount(pdfBuf)
  const pdfMerged = await pdfPdfkit.provider.merge([pdfBuf, pdfBuf])
  const pdfMergedPages = await pdfPdfkit.provider.getPageCount(pdfMerged)

  const puppDpiErr = await catchMsg(() => pdfPupp.provider.toImages(pdfBuf, { dpi: 5000 }))
  const puppQualErr = await catchMsg(() =>
    pdfPupp.provider.toImages(pdfBuf, { format: 'jpeg', quality: 101 }),
  )

  // Minimal 1x1 PNG bytes for imageDimensions
  const png1x1 = Buffer.from(
    '89504e470d0a1a0a0000000d494844520000000200000003080600000072b60d240000000049454e44ae426082',
    'hex',
  )
  const shotDims = shotPupp.imageDimensions(png1x1)
  const shotBothErr = await catchMsg(() =>
    shotPupp.provider.capture({ url: 'https://example.com', html: '<p>x</p>' }),
  )
  const shotBudgetErr = await catchMsg(() =>
    shotPupp.provider.capture({ html: '<p>x</p>' }, { width: 3840, height: 2400, scale: 3 }),
  )
  const shotBadUrlErr = await catchMsg(() =>
    shotPupp.provider.capture({ url: 'ftp://example.com/file' }),
  )

  const hbsProv = tplHbs.createProvider({ helpers: { shout: (s) => String(s).toUpperCase() } })
  hbsProv.registerPartial('greet', 'Hi {{name}}')
  const hbsOut = await hbsProv.render('{{> greet}} {{#if ok}}{{shout tag}}{{/if}} {{{raw}}}', {
    name: '<b>Ada</b>',
    ok: true,
    tag: 'go',
    raw: '<i>ok</i>',
  })
  const hbsComp = await hbsProv.compile('Hello {{who}}')
  const hbsCompOut = await hbsProv.renderCompiled(hbsComp, { who: 'World' })

  const mjmlProv = tplMjml.createProvider({ validationLevel: 'soft' })
  const mjmlOut = await mjmlProv.render(
    '<mjml><mj-body><mj-section><mj-column><mj-text>Hi {{name}}</mj-text></mj-column></mj-section></mj-body></mjml>',
    { name: 'Ada' },
  )

  const readSample =
    '<html><head><title>News</title><meta name="description" content="Summary text"></head><body><article><h1>Headline</h1><p>First paragraph of readable content with enough words to score well as an article.</p><a href="/about">About Us</a></article></body></html>'
  const readRes = webRead.extractReadable(readSample, {
    baseUrl: 'https://example.com/post',
    format: 'text',
    includeLinks: true,
  })
  const readModeErr = await catchMsg(() =>
    webRead.provider.extract({ html: '<p>hi</p>' }, { mode: 'browser' }),
  )
  const readPrivErr = await catchMsg(() =>
    webRead.provider.fetch({ url: 'http://169.254.169.254/latest' }),
  )

  out.bonds = {
    pdfjs: { limits: pdfjs.DOCUMENT_TEXT_LIMITS, pdfEmptyErr, pdfMaxErr },
    jimp: { fmts: jimpFmts, webpErr: jimpWebpErr },
    sharp: { hasCreate: sharpHasCreate },
    hls: { m3u8, master, badComp: hlsBadComp, badIdx: hlsBadIdx },
    pdfkit: {
      isPdf: pdfBuf.subarray(0, 5).toString('utf8') === '%PDF-',
      pages: pdfPages,
      mergedPages: pdfMergedPages,
    },
    pdfPupp: { dpiErr: puppDpiErr, qualErr: puppQualErr },
    shotPupp: {
      limits: shotPupp.SCREENSHOT_LIMITS,
      dims: shotDims,
      bothErr: shotBothErr,
      budgetErr: shotBudgetErr,
      badUrlErr: shotBadUrlErr,
    },
    hbs: { out: hbsOut, compOut: hbsCompOut },
    mjml: { hasHtml: mjmlOut.includes('<!doctype html>') && mjmlOut.includes('Hi Ada') },
    readability: {
      webLimits: webRead.WEB_CONTENT_LIMITS,
      fetchLimits: webRead.FETCH_LIMITS,
      title: readRes.title,
      desc: readRes.description,
      linkUrl: readRes.links?.[0]?.url,
      modeErr: readModeErr,
      privErr: readPrivErr,
    },
  }
}

// 11-16. AudioRender, CanvasRender, ExportPptx, ImageCompositor, VideoRender, WalletPass
{
  const audioArgs = audioRender.buildFfmpegArgs(
    {
      duration: 5,
      masterVolume: 0.8,
      channels: [
        {
          id: 'vocals',
          volume: 1,
          pan: 0,
          effects: [{ kind: 'lowpass', params: { frequency: 8000 } }],
          clips: [{ audioUrl: '/media/vox.wav', startTime: 0.5, duration: 2 }],
        },
      ],
    },
    { format: 'mp3', sampleRate: 44100, channels: 2, bitrate: '192k' },
    '/out/mix.mp3',
  )
  const audioBadFmt = await catchMsg(() => audioRender.assertAllowedAudioFormat('ogg'))
  const audioBadCh = await catchMsg(() => audioRender.assertSafeChannelId('bad channel!'))

  const canvasDoc = {
    width: 200,
    height: 100,
    background: '#ffffff',
    layers: [
      { kind: 'rect', x: 10, y: 20, width: 50, height: 30, fill: '#ff0000' },
      { kind: 'text', x: 15, y: 40, text: 'Hi', align: 'center', baseline: 'middle' },
    ],
  }
  const svgRes = await canvasRender.renderCanvasDocument(canvasDoc, { format: 'svg' })
  const pdfRes = await canvasRender.renderCanvasDocument(canvasDoc, { format: 'pdf' })
  const canvasBadFmt = await catchMsg(() =>
    canvasRender.renderCanvasDocument(canvasDoc, { format: 'bmp' }),
  )

  const pptxName = exportPptx.sanitizeFilename('Q4: Sales / Report?')
  const pptxMimePng = exportPptx.sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))
  const pptxBlockedIcns = exportPptx.sniffBlockedFormat(Buffer.from('icns0000'))
  const pptxBlockedErr = await catchMsg(() =>
    exportPptx.assertSafeImageFormat({ bytes: Buffer.from('icns0000') }),
  )
  const pptxOut = await exportPptx.exportPptx({
    title: 'Demo',
    slides: [{ elements: [{ kind: 'text', x: 1, y: 1, w: 5, h: 1, body: 'Slide 1' }] }],
  })

  const compBlend = [
    imgComp.blendChannel('normal', 100, 200),
    imgComp.blendChannel('multiply', 128, 200),
    imgComp.blendChannel('screen', 128, 200),
    imgComp.blendChannel('overlay', 128, 200),
  ]
  const compColors = [
    imgComp.parseCssColor('#0f8'),
    imgComp.parseCssColor('rgba(10, 20, 30, 0.5)'),
    imgComp.parseCssColor('transparent'),
    imgComp.parseCssColor('nope'),
  ]
  const compMeta = [imgComp.contentTypeForFormat('jpeg'), imgComp.extensionForFormat('jpeg')]

  const vidArgs = videoRender.buildFfmpegArgs({
    jobId: 'vrj_0123456789abcdef',
    timeline: {
      resolution: { width: 1280, height: 720 },
      fps: 30,
      duration: 4,
      tracks: [
        {
          id: 'v1',
          kind: 'video',
          effects: [{ kind: 'fade-in', start: 0, duration: 1 }],
          clips: [
            {
              id: 'c1',
              source: '/media/clip.mp4',
              start: 0,
              duration: 4,
            },
          ],
        },
      ],
    },
    options: { format: 'mp4', codec: 'libx264', outputPath: '/out/final.mp4', crf: 23 },
  })
  const vidProg = videoRender.parseFfmpegProgressSeconds('frame=10 time=00:01:23.50 bitrate=100k')
  const vidOddErr = await catchMsg(() => videoRender.assertEvenDimension(721, 'timeline.height'))

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const zipCrc = walletPass.crc32(Buffer.from('hello'))
  const zipSha1 = walletPass.sha1Hex(Buffer.from('hello'))
  const zipBuf = walletPass.buildZipBuffer([{ name: 'a.txt', data: Buffer.from('hi') }])
  const gwJwt = walletPass.createGoogleWalletJwt(
    { id: 'issuer.cls1' },
    { id: 'issuer.obj1', classId: 'issuer.cls1' },
    { clientEmail: 'svc@test.iam.gserviceaccount.com', privateKey },
    ['https://example.com'],
    'loyalty',
  )
  const gwParts = gwJwt.split('.')
  const gwHeader = JSON.parse(Buffer.from(gwParts[0], 'base64url').toString('utf8'))
  const gwPayload = JSON.parse(Buffer.from(gwParts[1], 'base64url').toString('utf8'))

  out.mediaUtils = {
    audio: { args: audioArgs, badFmt: audioBadFmt, badCh: audioBadCh },
    canvas: {
      svgCt: svgRes.contentType,
      svgHasRect: svgRes.buffer.toString('utf8').includes('<rect'),
      pdfIsPdf: pdfRes.buffer.subarray(0, 5).toString('utf8') === '%PDF-',
      badFmt: canvasBadFmt,
    },
    pptx: {
      name: pptxName,
      mimePng: pptxMimePng,
      blockedIcns: pptxBlockedIcns,
      blockedErr: pptxBlockedErr,
      isZip: pptxOut.buffer.subarray(0, 4).toString('hex') === '504b0304',
      ct: pptxOut.contentType,
    },
    compositor: { blend: compBlend, colors: compColors, meta: compMeta },
    video: { args: [...vidArgs], prog: vidProg, oddErr: vidOddErr },
    wallet: {
      ct: walletPass.PKPASS_CONTENT_TYPE,
      crc: zipCrc,
      sha1: zipSha1,
      zipMagic: zipBuf.subarray(0, 4).toString('hex'),
      gwHeader,
      gwAud: gwPayload.aud,
      gwTyp: gwPayload.typ,
      gwKeys: Object.keys(gwPayload.payload).sort(),
    },
  }
}

// 17-23. DatabaseRemote, FormulaEngine, GitWorkspace, Imap, LinkPreview, OEmbed, OpenApi
{
  const dbMut = [
    dbRemote.isMutating('SELECT 1'),
    dbRemote.isMutating('-- comment\nWITH x AS (SELECT 1) SELECT * FROM x'),
    dbRemote.isMutating('DELETE FROM users'),
    dbRemote.isMutating('/* c */ INSERT INTO t VALUES (1)'),
  ]
  const dbQuote = dbRemote.quoteIdentifier('my"table')
  const dbSchemeErr = await catchMsg(() =>
    dbRemote.serverTarget('socket:///var/run/pg', 'postgresql'),
  )
  const dbPrivErr = await catchMsg(() =>
    dbRemote.serverTarget('postgresql://u:p@127.0.0.1:5432/db', 'postgresql'),
  )
  const dbSqlNoRoots = await catchMsg(() => dbRemote.sqliteFileWithin('/tmp/a.db', []))

  const sh = new formula.Sheet()
  sh.setValue('A1', 10)
  sh.setValue('A2', 20)
  sh.setValue('A3', 30)
  sh.setFormula('B1', '=SUM(A1:A3)')
  sh.setFormula('B2', '=IF(B1>50, UPPER("ok") & "!", "no")')
  sh.setFormula('B3', '=AVERAGE(A1:A3) + ROUND(3.14159, 2)')
  sh.setFormula('C1', '=C2 + 1')
  sh.setFormula('C2', '=C1 + 1')
  const fColIdx = formula.columnLettersToIndex('AA')
  const fColLet = formula.columnIndexToLetters(26)

  const gwSkip = [...gitWs.DEFAULT_SKIP_DIRS]
  const gwReasons = gitWs.UNREADABLE_REASONS
  const gwMismatches = gitWs.RECONSTRUCTION_MISMATCH_KINDS

  const imapHdrs = imap.parseHeaders('Subject: Hello\r\n  World\r\nReceived: a\r\nReceived: b\r\n')
  const imapFlat = imap.flattenBodyStructure({
    childNodes: [
      { part: '1', type: 'text/plain', size: 12 },
      {
        part: '2',
        type: 'application/pdf',
        disposition: 'attachment',
        dispositionParameters: { filename: 'inv.pdf' },
        size: 42,
      },
    ],
  })
  const imapHasAtt = imap.detectHasAttachments({
    childNodes: [
      { part: '1', type: 'text/plain' },
      {
        part: '2',
        type: 'application/pdf',
        disposition: 'attachment',
        dispositionParameters: { filename: 'inv.pdf' },
      },
    ],
  })

  const lpPriv = [
    linkPrev.isPrivateHost('localhost'),
    linkPrev.isPrivateHost('10.0.0.1'),
    linkPrev.isPrivateHost('172.16.5.1'),
    linkPrev.isPrivateHost('192.168.1.1'),
    linkPrev.isPrivateHost('::1'),
    linkPrev.isPrivateHost('example.com'),
  ]
  const lpParsed = linkPrev.parseHtml(
    '<html><head><title>Fallback</title><meta property="og:title" content="OG &amp; Title"><meta name="description" content="Desc"><meta property="og:image" content="/img/card.png"><link rel="alternate" type="application/json+oembed" href="/oembed.json"></head><body></body></html>',
    'https://example.com/posts/1',
  )

  const oeProv = oembedPkg.findProvider('https://youtu.be/abc123')
  const oeEndpoint = oembedPkg.buildProviderEndpoint(oeProv, 'https://youtu.be/abc123', 640, 360)
  const oeSan = oembedPkg.sanitizeHtml(
    '<iframe src="https://ok"></iframe><script>alert(1)</script><a href="javascript:evil()" onclick="x()">hi</a>',
  )

  const oaDoc = openapi.defineOpenApi({ info: { title: 'Demo API', version: '1.0.0' } })
  const oaOp = openapi.routeToOperation({
    method: 'post',
    path: '/items/:id',
    summary: 'Create item',
    request: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 2 } } },
      body: {
        type: 'object',
        required: ['name'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1 },
          count: { type: 'integer', minimum: 0 },
        },
      },
    },
    response: { 201: { type: 'object', properties: { ok: { type: 'boolean' } } } },
  })
  openapi.addRouteToDoc(oaDoc, { method: 'post', path: '/items/:id' }, oaOp)
  const oaOk = openapi.validateRequest(oaOp, {
    params: { id: 'ab' },
    body: { name: 'pen', count: 3 },
  })
  const oaBad = openapi.validateRequest(oaOp, { params: { id: 'a' }, body: { extra: 1 } })

  out.netFormulaOpenApi = {
    dbRemote: {
      mut: dbMut,
      quote: dbQuote,
      schemeErr: dbSchemeErr,
      privErr: dbPrivErr,
      sqlNoRoots: dbSqlNoRoots,
    },
    formula: {
      b1: sh.getValue('B1'),
      b2: sh.getValue('B2'),
      b3: sh.getValue('B3'),
      circ: sh.getValue('C1'),
      colIdx: fColIdx,
      colLet: fColLet,
    },
    gitWs: { skip: gwSkip, reasons: gwReasons, mismatches: gwMismatches },
    imap: {
      hdrs: imapHdrs,
      flatLen: imapFlat.length,
      textKind: imap.classifyTextPart(imapFlat[0]),
      attFlag: imap.isAttachmentPart(imapFlat[1]),
      hasAtt: imapHasAtt,
    },
    linkPrev: { ua: linkPrev.DEFAULT_USER_AGENT, priv: lpPriv, parsed: lpParsed },
    oembed: {
      ua: oembedPkg.DEFAULT_USER_AGENT,
      provName: oeProv?.name,
      endpoint: oeEndpoint,
      san: oeSan,
    },
    openapi: {
      ver: oaDoc.openapi,
      pathKeys: Object.keys(oaDoc.paths),
      okSuccess: oaOk.success,
      badSuccess: oaBad.success,
      badCount: oaBad.errors?.length ?? 0,
    },
  }
}

console.log(JSON.stringify(out))
process.exit(0)
