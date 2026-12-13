import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks).toString('utf8')
      const result = await handler(req, body)
      res.writeHead(result.status ?? 200, {
        'Content-Type': result.contentType ?? 'application/json',
        ...(result.headers ?? {}),
      })
      res.end(result.body ?? '')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => {
          server.closeAllConnections?.()
          return new Promise((r) => server.close(r))
        },
      })
    })
  })
}

async function capture(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    return {
      ok: false,
      message: err?.message ?? String(err),
      status: err?.status ?? null,
      errorKey: err?.errorKey ?? null,
    }
  }
}

if (input.mode === 'pdf-molecule') {
  const mod = await import('@molecule/api-pdf-molecule')
  const { PDFDocument } = await import('pdf-lib')

  // Create a real 2-page PDF with metadata via pdf-lib
  const doc = await PDFDocument.create()
  doc.setTitle('Quarterly Report')
  doc.setAuthor('Molecule Team')
  doc.setSubject('Q4 Metrics')
  doc.setCreator('Molecule Generator')
  doc.addPage([600, 400])
  doc.addPage([600, 400])
  const pdfBytes = Buffer.from(await doc.save())

  const requests = []
  const srv = await startServer((req, body) => {
    const parsed = body ? JSON.parse(body) : {}
    requests.push({ path: req.url, auth: req.headers.authorization, body: parsed })
    if (req.url === '/pdf/from-html' && parsed.html === 'fail-402') {
      return {
        status: 402,
        body: JSON.stringify({ error: 'quota exceeded', errorKey: 'billing.quotaExceeded' }),
      }
    }
    return {
      status: 200,
      body: JSON.stringify({
        data: pdfBytes.toString('base64'),
        mimeType: 'application/pdf',
        pageCount: 2,
        bytes: pdfBytes.length,
      }),
    }
  })

  try {
    const p = new mod.MoleculePdfProvider({ apiKey: 'mol_test_key', servicesUrl: srv.url })
    const rendered = await p.render('<h1>Hello</h1>', { format: 'A4' })
    const merged = await p.merge([pdfBytes, pdfBytes])
    const watermarked = await p.addWatermark(pdfBytes, 'CONFIDENTIAL')
    const pageCount = await p.getPageCount(pdfBytes)
    const meta = await p.getMetadata(pdfBytes)

    const emptyHtmlErr = await capture(() => p.fromHTML(''))
    const fromTemplateErr = await capture(() => p.fromTemplate())
    const emptyMergeErr = await capture(() => p.merge([]))
    const badWatermarkErr = await capture(() => p.addWatermark(pdfBytes, '   '))
    const err402 = await capture(() => p.fromHTML('fail-402'))
    const noKeyErr = await capture(() =>
      new mod.MoleculePdfProvider({ apiKey: '', servicesUrl: srv.url }).fromHTML('<p>x</p>'),
    )
    const cleartextErr = await capture(
      () =>
        new mod.MoleculePdfProvider({ apiKey: 'k', servicesUrl: 'http://example.com/services' }),
    )

    console.log(
      JSON.stringify({
        defaultUrl: mod.DEFAULT_SERVICES_URL,
        limits: mod.PDF_SERVICE_LIMITS,
        samplePdfB64: pdfBytes.toString('base64'),
        rendered,
        mergedLen: merged.length,
        watermarkedLen: watermarked.length,
        pageCount,
        meta: {
          pageCount: meta.pageCount,
          title: meta.title,
          author: meta.author,
          subject: meta.subject,
          creator: meta.creator,
        },
        requests,
        errors: {
          emptyHtmlErr,
          fromTemplateErr,
          emptyMergeErr,
          badWatermarkErr,
          err402,
          noKeyErr,
          cleartextErr,
        },
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'hls') {
  const mod = await import('@molecule/api-media-streaming-hls')

  const segs = [
    { index: 0, duration: 6, uri: '/s1/seg-000.ts' },
    { index: 1, duration: 4.5, uri: '/s1/seg-001.ts' },
  ]
  const mediaPlaylist = mod.generateMediaPlaylist(segs, { version: 3, playlistType: 'vod' })
  const masterPlaylist = mod.generateMasterPlaylist([
    { profile: '720p', uri: '/s1/720p/index.m3u8', width: 1280, height: 720, bitrate: 2800000 },
    { profile: '360p', uri: '/s1/360p/index.m3u8', width: 640, height: 360, bitrate: 800000 },
  ])

  const dir = mkdtempSync(join(tmpdir(), 'mol-hls-ref-'))
  try {
    const p = mod.createProvider({ outputBasePath: dir, segmentDuration: 6, hlsVersion: 3 })
    const manifest = p.generateManifest(segs)
    const badStreamErr = await capture(() => p.getSegment('../etc', 0))
    const badSegIdxErr = await capture(() => p.getSegment('stream-1', -1))
    const ssrfUrlErr = await capture(() =>
      p.createStream('http://169.254.169.254/latest/meta-data/'),
    )
    const ssrfSchemeErr = await capture(() => p.createStream('http:host/video.mp4'))
    const relPathErr = await capture(() => p.createStream('relative/video.mp4'))

    console.log(
      JSON.stringify({
        mediaPlaylist,
        masterPlaylist,
        manifest,
        errors: { badStreamErr, badSegIdxErr, ssrfUrlErr, ssrfSchemeErr, relPathErr },
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (input.mode === 'mjml') {
  const mod = await import('@molecule/api-templating-mjml')

  const p = mod.createProvider({
    validationLevel: 'strict',
    helpers: { upper: (v) => String(v).toUpperCase() },
    partials: { greeting: '<mj-text>Hello {{upper team}} {{name}}</mj-text>' },
  })
  const tpl =
    '<mjml><mj-head><mj-title>Welcome Mail</mj-title><mj-preview>Short preview</mj-preview></mj-head><mj-body><mj-section><mj-column>{{> greeting}}<mj-button href="https://example.com">Go</mj-button></mj-column></mj-section></mj-body></mjml>'
  const rendered = await p.render(tpl, { team: 'molecule', name: '<Alice>' })
  const unescaped = await p.render(
    '<mjml><mj-body><mj-section><mj-column><mj-text>{{raw}}</mj-text></mj-column></mj-section></mj-body></mjml>',
    { raw: '<b>Bold</b>' },
    { escape: false },
  )
  const compiled = await p.compile(
    '<mjml><mj-body><mj-section><mj-column><mj-text>Hi {{who}}</mj-text></mj-column></mj-section></mj-body></mjml>',
  )
  const compiledHtml = await p.renderCompiled(compiled, { who: 'Bob' })
  const badStrictErr = await capture(() =>
    p.render('<mjml><mj-body><mj-bogus>x</mj-bogus></mj-body></mjml>', {}),
  )

  console.log(
    JSON.stringify({
      renderedHasDoctype: rendered.toLowerCase().includes('<!doctype html>'),
      renderedHasTitle: rendered.includes('<title>Welcome Mail</title>'),
      renderedHasEscapedName: rendered.includes('Hello MOLECULE &lt;Alice&gt;'),
      renderedHasButton: rendered.includes('https://example.com') && rendered.includes('Go'),
      unescapedHasBold: unescaped.includes('<b>Bold</b>'),
      compiledIdPrefix: compiled.id.startsWith('mjml-'),
      compiledHasBob: compiledHtml.includes('Hi Bob'),
      badStrictThrew: !badStrictErr.ok,
      badStrictMentionsBogus: badStrictErr.message?.includes('mj-bogus'),
    }),
  )
} else if (input.mode === 'readability') {
  const mod = await import('@molecule/api-web-content-readability')

  const html = `<!doctype html><html><head><title>Molecule Guide</title><meta name="description" content="Clean guide to molecule"><style>.x{color:red}</style></head><body><article><h1>Getting Started</h1><p>Molecule provides composable full-stack packages for modern apps with strong contracts and clear boundaries across runtimes.</p><p>Read the <a href="/docs/intro">Intro Docs</a> or visit <a href="https://molecule.dev/">Molecule Home</a>.</p></article><script>window.evil=1</script></body></html>`

  const srv = await startServer((req) => {
    if (req.url === '/redirect') {
      return { status: 302, headers: { location: '/article' }, body: '' }
    }
    return { status: 200, contentType: 'text/html; charset=utf-8', body: html }
  })

  try {
    const publicOnly = mod.createProvider()
    const privateAllowed = mod.createProvider({ allowPrivateNetworks: true })

    const extMd = await publicOnly.extract(
      { html, baseUrl: 'https://docs.example.com/start' },
      { format: 'markdown', includeLinks: true },
    )
    const extTxt = await publicOnly.extract({ html }, { format: 'text' })
    const fetched = await privateAllowed.fetch(
      { url: `${srv.url}/redirect` },
      { format: 'markdown', includeLinks: true },
    )

    const privateRefused = await capture(() => publicOnly.fetch({ url: `${srv.url}/article` }))
    const browserModeErr = await capture(() => publicOnly.extract({ html }, { mode: 'browser' }))
    const settleErr = await capture(() => publicOnly.extract({ html }, { settleMs: 100 }))
    const bothErr = await capture(() => publicOnly.extract({ url: 'https://example.com', html }))
    const badFmtErr = await capture(() => publicOnly.extract({ html }, { format: 'xml' }))

    console.log(
      JSON.stringify({
        limits: mod.WEB_CONTENT_LIMITS,
        fetchLimits: mod.FETCH_LIMITS,
        extMd: {
          url: extMd.url,
          title: extMd.title,
          description: extMd.description,
          format: extMd.format,
          links: extMd.links,
          truncated: extMd.truncated,
          bytes: extMd.bytes,
          hasHeading: extMd.content.includes('Getting Started'),
          noScript: !extMd.content.includes('window.evil'),
        },
        extTxt: {
          title: extTxt.title,
          format: extTxt.format,
          bytes: extTxt.bytes,
          hasPhrase: extTxt.content.includes('composable full-stack packages'),
        },
        fetched: {
          url: fetched.url,
          finalUrl: fetched.finalUrl,
          statusCode: fetched.statusCode,
          title: fetched.title,
          bytes: fetched.bytes,
          linksCount: fetched.links?.length ?? 0,
        },
        errors: { privateRefused, browserModeErr, settleErr, bothErr, badFmtErr },
      }),
    )
  } finally {
    await srv.close()
  }
}
