import { createServer } from 'node:http'
import { registerHooks } from 'node:module'

const mode = process.argv[2]

async function captureError(fn) {
  try {
    await fn()
    return null
  } catch (err) {
    return {
      name: err?.name ?? 'Error',
      message: err?.message ?? String(err),
      ...(err?.errorKey !== undefined ? { errorKey: err.errorKey } : {}),
      ...(err?.partialText !== undefined ? { partialText: err.partialText } : {}),
      ...(err?.maxOutputTokens !== undefined ? { maxOutputTokens: err.maxOutputTokens } : {}),
    }
  }
}

if (mode === 'document-text-pdfjs') {
  const { default: PDFDocument } = await import('pdfkit')
  const mod = await import('@molecule/api-document-text-pdfjs')
  const pdfBuffer = await new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      compress: false,
      info: {
        Title: 'Quarterly Report',
        Author: 'Ada Lovelace',
        Subject: 'Engineering',
      },
    })
    const chunks = []
    doc.on('data', (chunk) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    doc.text('Page One Summary')
    doc.text('Revenue grew twenty percent.')
    doc.addPage()
    doc.text('Page Two Details')
    doc.text('Operating margin improved.')
    doc.end()
  })

  const provider = mod.createProvider()
  const full = await provider.extract({ data: pdfBuffer })
  const limited = await provider.extract({ data: pdfBuffer }, { maxPages: 1 })
  const noPages = await provider.extract({ data: pdfBuffer }, { includePages: false })
  const truncatedProvider = mod.createProvider({ maxTextChars: 12 })
  const truncated = await truncatedProvider.extract({ data: pdfBuffer })

  const errors = {
    emptyData: await captureError(() => provider.extract({ data: new Uint8Array(0) })),
    emptyPassword: await captureError(() => provider.extract({ data: pdfBuffer, password: '' })),
    longPassword: await captureError(() =>
      provider.extract({ data: pdfBuffer, password: 'x'.repeat(257) }),
    ),
    maxPagesZero: await captureError(() => provider.extract({ data: pdfBuffer }, { maxPages: 0 })),
    maxPagesTooHigh: await captureError(() =>
      provider.extract({ data: pdfBuffer }, { maxPages: 501 }),
    ),
    badIncludePages: await captureError(() =>
      provider.extract({ data: pdfBuffer }, { includePages: 'yes' }),
    ),
  }

  console.log(
    JSON.stringify({
      limits: mod.DOCUMENT_TEXT_LIMITS,
      name: provider.name,
      pdfBase64: pdfBuffer.toString('base64'),
      full,
      limited,
      noPages,
      truncated,
      errors,
    }),
  )
} else if (mode === 'ocr-teleocr') {
  const mod = await import('@molecule/api-ocr-teleocr')

  const capturedRequests = []
  const okAi = {
    name: 'mock-ai',
    async *chat(params) {
      capturedRequests.push(params)
      yield { type: 'text', content: '  Invoice #1042\n' }
      yield { type: 'text', content: 'Total: $99.00  ' }
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 12 } }
      yield { type: 'done', usage: { inputTokens: 20, outputTokens: 12 } }
    },
  }

  const provider = mod.createProvider({
    ai: okAi,
    model: 'custom/teleocr',
    maxOutputTokens: 128,
  })
  const sampleBytes = Buffer.from('fake-png-bytes', 'utf8')
  const okResult = await provider.recognize(
    { mimeType: 'image/png', data: sampleBytes },
    { language: 'eng' },
  )

  const truncAi = {
    name: 'mock-ai-trunc',
    async *chat() {
      yield { type: 'text', content: 'Partial page text' }
      yield { type: 'done', usage: { inputTokens: 10, outputTokens: 64 } }
    },
  }
  const truncProvider = mod.createProvider({ ai: truncAi, maxOutputTokens: 64 })
  const truncError = await captureError(() =>
    truncProvider.recognize({ mimeType: 'image/jpeg', data: sampleBytes }),
  )

  const errAi = {
    name: 'mock-ai-err',
    async *chat() {
      yield { type: 'error', message: 'server overloaded', errorKey: 'ai.error.overloaded' }
    },
  }
  const errProvider = mod.createProvider({ ai: errAi })
  const modelError = await captureError(() =>
    errProvider.recognize({ mimeType: 'image/png', data: sampleBytes }),
  )

  const otslSimple = '<fcel>Name<fcel>Score<nl><fcel>A & B<fcel>9\'5<nl>'
  const otslMerged =
    '<fcel>Header<lcel><fcel>Total<nl><fcel>Row1<fcel>10<fcel>10<nl><ucel><fcel>20<ecel><nl>'
  const otslXcel = '<fcel>Top<lcel><nl><ucel><xcel><nl>'

  console.log(
    JSON.stringify({
      name: provider.name,
      defaults: {
        model: mod.DEFAULT_TELEOCR_MODEL,
        maxOutputTokens: mod.DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
        systemPrompt: mod.TELEOCR_SYSTEM_PROMPT,
        layoutImageSize: mod.TELEOCR_LAYOUT_IMAGE_SIZE,
        prompts: mod.TELEOCR_PROMPTS,
        otslTokens: mod.OTSL_TOKENS,
      },
      capturedRequest: capturedRequests[0],
      okResult,
      truncError,
      modelError,
      otsl: {
        simple: mod.convertOtslToHtml(otslSimple),
        merged: mod.convertOtslToHtml(otslMerged),
        xcel: mod.convertOtslToHtml(otslXcel),
        passthrough: mod.convertOtslToHtml('<table><tr><td>ok</td></tr></table>'),
        empty: mod.convertOtslToHtml('plain text without tokens'),
      },
      formulas: {
        brackets: mod.formatFormula('  \\[ E = mc^2 \\]  '),
        bare: mod.formatFormula('\\frac{a}{b}'),
        alreadyDouble: mod.formatFormula('$$x + y$$'),
        alreadySingle: mod.formatFormula('$a^2$'),
      },
    }),
  )
} else if (mode === 'ocr-tesseract') {
  const createdWorkers = []
  const terminated = []
  const stubSource = `
    export async function createWorker(language, oem, options) {
      globalThis.__tessEvents.created.push({ language, oem, options });
      return {
        async recognize(buf) {
          const text = 'OCR[' + language + ']:' + buf.toString('utf8');
          if (language === 'no_conf') {
            return { data: { text } };
          }
          return { data: { text, confidence: 92.5 } };
        },
        async terminate() {
          globalThis.__tessEvents.terminated.push(language);
        },
      };
    }
  `
  globalThis.__tessEvents = { created: createdWorkers, terminated }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'tesseract.js') {
        return { url: 'stub:tesseract.js', shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'stub:tesseract.js') {
        return { format: 'module', source: stubSource, shortCircuit: true }
      }
      return nextLoad(url, context)
    },
  })

  const mod = await import('@molecule/api-ocr-tesseract')
  const provider = mod.createProvider({ langPath: '/tessdata', gzip: false })
  const img = Buffer.from('hello', 'utf8')
  const r1 = await provider.recognize({ mimeType: 'image/png', data: img })
  const r2 = await provider.recognize({ mimeType: 'image/png', data: img })
  const r3 = await provider.recognize({ mimeType: 'image/png', data: img }, { language: 'eng+deu' })
  const r4 = await provider.recognize({ mimeType: 'image/png', data: img }, { language: 'no_conf' })
  await provider.dispose()

  const invalidLanguages = ['', '../etc/passwd', 'eng/deu', 'eng deu', '+eng', 'eng+']
  const validationErrors = {}
  for (const lang of invalidLanguages) {
    validationErrors[lang] = await captureError(() =>
      provider.recognize({ mimeType: 'image/png', data: img }, { language: lang }),
    )
  }

  console.log(
    JSON.stringify({
      name: provider.name,
      r1,
      r2,
      r3,
      r4,
      createdWorkers,
      terminated,
      validationErrors,
    }),
  )
} else if (mode === 'templating-mjml') {
  const mod = await import('@molecule/api-templating-mjml')
  const provider = mod.createProvider({
    helpers: {
      upper: (v) => String(v).toUpperCase(),
    },
    partials: {
      sig: '<mj-text>Regards, {{company}}</mj-text>',
    },
  })
  provider.registerHelper('greet', (name) => `Hello ${name}`)
  provider.registerPartial('badge', '<mj-text>Plan: {{plan}}</mj-text>')

  const tpl = [
    '<mjml>',
    '  <mj-head>',
    '    <mj-title>{{title}}</mj-title>',
    '    <mj-preview>{{preview}}</mj-preview>',
    '    <mj-style>.accent { color: #ff0000; }</mj-style>',
    '  </mj-head>',
    '  <mj-body background-color="#f4f4f4">',
    '    <mj-section>',
    '      <mj-column>',
    '        <mj-text>{{greet user}} - {{upper role}}</mj-text>',
    '        <mj-text>{{note}}</mj-text>',
    '        <mj-button href="{{ctaUrl}}">{{ctaLabel}}</mj-button>',
    '        {{> badge}}',
    '        {{> sig}}',
    '      </mj-column>',
    '    </mj-section>',
    '  </mj-body>',
    '</mjml>',
  ].join('\n')

  const data = {
    title: 'Welcome Email',
    preview: 'Quick preview line',
    user: 'Ada',
    role: 'admin',
    note: '<b>Safe</b> & sound',
    ctaUrl: 'https://example.com/start',
    ctaLabel: 'Get Started',
    plan: 'Pro',
    company: 'Molecule',
  }

  const rendered = await provider.render(tpl, data)
  const unescaped = await provider.render(tpl, data, {
    escape: false,
    helpers: { upper: (v) => `LOCAL:${String(v).toUpperCase()}` },
  })
  const compiled = await provider.compile(tpl)
  const fromCompiled = await provider.renderCompiled(compiled, { ...data, user: 'Grace' })

  const strictProvider = mod.createProvider({ validationLevel: 'strict' })
  const invalidMjml =
    '<mjml><mj-body><mj-section><mj-column><mj-unknown>Bad</mj-unknown></mj-column></mj-section></mj-body></mjml>'
  const strictError = await captureError(() => strictProvider.render(invalidMjml, {}))
  const strictCompiled = await strictProvider.compile(invalidMjml)
  const strictCompiledHtml = await strictProvider.renderCompiled(strictCompiled, {})

  const softProvider = mod.createProvider({ validationLevel: 'soft' })
  const softRendered = await softProvider.render(invalidMjml, {})

  console.log(
    JSON.stringify({
      compiledIdPrefix: compiled.id.startsWith('mjml-'),
      renderedHasDoctype: rendered.toLowerCase().includes('<!doctype html>'),
      renderedHasTitle: rendered.includes('<title>Welcome Email</title>'),
      renderedHasPreview: rendered.includes('Quick preview line'),
      renderedHasGreeting: rendered.includes('Hello Ada - ADMIN'),
      renderedEscapedNote: rendered.includes('&lt;b&gt;Safe&lt;/b&gt; &amp; sound'),
      renderedHasButtonHref: rendered.includes('https://example.com/start'),
      renderedHasButtonLabel: rendered.includes('Get Started'),
      renderedHasPartials: rendered.includes('Plan: Pro') && rendered.includes('Regards, Molecule'),
      unescapedHasRawBold: unescaped.includes('<b>Safe</b> & sound'),
      unescapedHasLocalHelper: unescaped.includes('LOCAL:ADMIN'),
      fromCompiledHasGrace: fromCompiled.includes('Hello Grace - ADMIN'),
      strictThrew: strictError !== null,
      strictErrorMentionsTag: strictError?.message?.includes('mj-unknown') ?? false,
      strictCompiledSucceeded: strictCompiledHtml.toLowerCase().includes('<!doctype html>'),
      softRenderedSucceeded: softRendered.toLowerCase().includes('<!doctype html>'),
    }),
  )
} else if (mode === 'web-content-readability') {
  const mod = await import('@molecule/api-web-content-readability')
  const provider = mod.createProvider()

  const articleHtml = [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <title>Launch Notes</title>',
    '  <meta name="description" content="Summary of the latest platform release.">',
    '</head>',
    '<body>',
    '  <nav><a href="/home">Home</a> <a href="https://docs.example.com/guide">Docs</a></nav>',
    '  <article>',
    '    <h1>Launch Notes</h1>',
    '    <p>This release introduces <strong>fast extraction</strong> and reliable links for developers working across multiple runtimes and environments.</p>',
    '    <p>Read the <a href="/changelog">full changelog</a> or visit <a href="https://docs.example.com/guide">Docs</a> or email <a href="mailto:hi@example.com">support</a>.</p>',
    '    <ul><li>First feature</li><li>Second feature</li></ul>',
    '    <pre><code class="language-ts">const x = 1</code></pre>',
    '  </article>',
    '  <footer>Copyright 2026</footer>',
    '</body>',
    '</html>',
  ].join('\n')

  const extractedMd = await provider.extract(
    { html: articleHtml, baseUrl: 'https://news.example.com/posts/1' },
    { format: 'markdown', includeLinks: true },
  )
  const extractedText = await provider.extract(
    { html: articleHtml },
    { format: 'text', includeLinks: false },
  )
  const extractedNoBaseLinks = mod.extractReadable(articleHtml, {
    includeLinks: true,
    maxContentChars: 30,
  })

  // Local server to test fetch() + redirect + size cap
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/article' })
      res.end()
    } else if (req.url === '/article') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(articleHtml)
    } else if (req.url === '/huge') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('x'.repeat(2048))
    } else if (req.url === '/to-private') {
      res.writeHead(302, { Location: 'http://127.0.0.1/secret' })
      res.end()
    } else {
      res.writeHead(404)
      res.end('not found')
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const localProvider = mod.createProvider({ allowPrivateNetworks: true })
  const fetched = await localProvider.fetch(
    { url: `http://127.0.0.1:${port}/redirect` },
    { format: 'text', includeLinks: true },
  )

  const tinyProvider = mod.createProvider({
    allowPrivateNetworks: true,
    maxFetchBytes: 1024,
  })
  const oversizeError = await captureError(() =>
    tinyProvider.fetch({ url: `http://127.0.0.1:${port}/huge` }),
  )

  const ssrfErrors = {
    loopbackV4: await captureError(() => provider.fetch({ url: 'http://127.0.0.1/secret' })),
    metadata: await captureError(() =>
      provider.fetch({ url: 'http://169.254.169.254/latest/meta-data/' }),
    ),
    rfc1918: await captureError(() => provider.fetch({ url: 'http://10.0.0.1/admin' })),
    loopbackV6: await captureError(() => provider.fetch({ url: 'http://[::1]/secret' })),
  }

  const planErrors = {
    neither: await captureError(() => provider.extract({})),
    both: await captureError(() =>
      provider.extract({ url: 'https://example.com', html: '<p>hi</p>' }),
    ),
    emptyUrl: await captureError(() => provider.fetch({ url: '   ' })),
    badScheme: await captureError(() => provider.fetch({ url: 'ftp://example.com/file' })),
    emptyHtml: await captureError(() => provider.extract({ html: '' })),
    badBaseUrl: await captureError(() =>
      provider.extract({ html: '<p>hi</p>', baseUrl: 'javascript:alert(1)' }),
    ),
    browserMode: await captureError(() =>
      provider.extract({ html: '<p>hi</p>' }, { mode: 'browser' }),
    ),
    badFormat: await captureError(() =>
      provider.extract({ html: '<p>hi</p>' }, { format: 'xml' }),
    ),
    badIncludeLinks: await captureError(() =>
      provider.extract({ html: '<p>hi</p>' }, { includeLinks: 'yes' }),
    ),
    settleNeg: await captureError(() =>
      provider.extract({ html: '<p>hi</p>' }, { settleMs: -1 }),
    ),
    settleHigh: await captureError(() =>
      provider.extract({ html: '<p>hi</p>' }, { settleMs: 5001 }),
    ),
    settlePos: await captureError(() =>
      provider.extract({ html: '<p>hi</p>' }, { settleMs: 100 }),
    ),
  }

  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))

  console.log(
    JSON.stringify({
      limits: mod.WEB_CONTENT_LIMITS,
      fetchLimits: mod.FETCH_LIMITS,
      articleHtml,
      extractedMd,
      extractedText,
      extractedNoBaseLinks,
      fetched: {
        statusCode: fetched.statusCode,
        contentType: fetched.contentType,
        finalPath: new URL(fetched.finalUrl).pathname,
        title: fetched.title,
        description: fetched.description,
        format: fetched.format,
        truncated: fetched.truncated,
        bytes: fetched.bytes,
        linkPaths: (fetched.links ?? []).map((l) => ({
          path: new URL(l.url).pathname,
          text: l.text,
        })),
      },
      oversizeError,
      ssrfErrors,
      planErrors,
    }),
  )
} else {
  throw new Error(`Unknown mode: ${mode}`)
}
