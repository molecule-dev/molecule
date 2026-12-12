import {
  Sheet,
  collectReferences,
  columnIndexToLetters,
  columnLettersToIndex,
  compareValues,
  coordKey,
  dateToSerial,
  evaluate,
  formatCellReference,
  isError,
  iterateRange,
  makeError,
  parseCellRange,
  parseCellReference,
  parseFormula,
  serialToDate,
  toBoolean,
  toNumber,
  toStringValue,
  tokenize,
  topologicalSort,
} from '@molecule/api-formula-engine'
import {
  PNG_CONTENT_TYPE,
  SVG_CONTENT_TYPE,
  buildMatrix,
  buildSvgPath,
  createQrCodeHandler,
  generateQrCode,
  parseColor,
  renderPng,
  renderSvg,
} from '@molecule/api-qr-code'
import {
  addRouteToDoc,
  annotateOperation,
  createOpenApiHandler,
  defineOpenApi,
  isJsonSchema,
  isZodSchema,
  normalizePath,
  resolveRef,
  routeToOperation,
  validateRequest,
  zodToJsonSchema,
} from '@molecule/api-openapi'
import {
  DEFAULT_USER_AGENT as LP_UA,
  fetchHtml,
  getLinkPreview,
  isHostBlocked,
  isIpLiteral,
  isPrivateAddress,
  isPrivateHost,
  isPrivateIPv4,
  isPrivateIPv6,
  parseHtml,
  resolveUrl,
  validateUrl as lpValidateUrl,
} from '@molecule/api-link-preview'
import {
  DEFAULT_USER_AGENT as OEMBED_UA,
  buildProviderEndpoint,
  builtinProviders,
  discoverOembedUrl,
  findProvider,
  oembed,
  sanitizeHtml,
} from '@molecule/api-oembed'
import {
  classifyTextPart,
  connectImap,
  detectHasAttachments,
  flattenBodyStructure,
  isAttachmentPart,
  normalizeAddresses,
  normalizeDate,
  normalizeEnvelope,
  normalizeFlags,
  normalizeFolder,
  normalizeSubject,
  parseHeaders,
} from '@molecule/api-imap'
import { z } from 'zod'

// --- 1. formula-engine ---
const sheet = new Sheet()
sheet.setValue('A1', 10)
sheet.setValue('A2', 20)
sheet.setValue('A3', 30)
sheet.setFormula('B1', '=SUM(A1:A3)')
sheet.setFormula('B2', '=AVERAGE(A1:A3)')
sheet.setFormula('B3', '=IF(B1>50, "high", "low")')
sheet.setFormula('C1', '=CONCAT("val=", B1, "-", LOWER("OK"))')
sheet.setFormula(
  'C2',
  '=ROUND(3.5, 0) + FLOOR(2.9) + CEILING(2.1) + ABS(-4) + SQRT(9) + POWER(2, 3) + MOD(10, 3)',
)
sheet.setFormula('C3', '=DATEDIFF(DATE(2026, 1, 1), DATE(2026, 4, 1), "D")')
sheet.setFormula('D1', '=MIN(A1:A3) + MAX(A1:A3)')
sheet.setFormula('D2', '=COUNT(A1:A3) + COUNTA(A1:A3, "x")')
sheet.setFormula('D3', '=SUMIF(A1:A3, ">15")')
sheet.setFormula('E1', '=COUNTIF(A1:A3, ">=20")')
sheet.setFormula('E2', '=1/0')
sheet.setFormula('E3', '=IFERROR(E2, 99)')
sheet.setFormula('F1', '=F2+1')
sheet.setFormula('F2', '=F1+1')
sheet.setFormula('G1', '=LEFT(TRIM("  hello world  "), 5)')
sheet.setFormula('G2', '=RIGHT("abcdef", 2)')
sheet.setFormula('G3', '=MID("abcdef", 2, 3)')
sheet.setFormula('H1', '=LEN("molecule")')
sheet.setFormula('H2', '=AND(TRUE, NOT(FALSE), OR(FALSE, 1))')
sheet.setFormula('H3', '=ISBLANK(Z9)')

const customSheet = new Sheet()
customSheet.setValue('A1', 21)
const customEval = customSheet.evaluateFormula('=YEAR(TODAY()) + MONTH(NOW()) + A1', {
  now: () => new Date(Date.UTC(2026, 3, 1, 12, 0, 0)),
})

const range = parseCellRange('A1:B2')
const rawTopo = topologicalSort(
  new Map([
    ['A', new Set(['B'])],
    ['B', new Set(['C'])],
  ]),
  ['A', 'B', 'C'],
)
const rawTopoCycle = topologicalSort(
  new Map([
    ['A', new Set(['B'])],
    ['B', new Set(['A'])],
  ]),
  ['A', 'B'],
)
const formulaEngine = {
  cols: [
    columnLettersToIndex('A'),
    columnLettersToIndex('Z'),
    columnLettersToIndex('AA'),
    columnIndexToLetters(0),
    columnIndexToLetters(25),
    columnIndexToLetters(26),
  ],
  refs: [
    parseCellReference('B12'),
    parseCellReference('$C$4'),
    parseCellReference('bad'),
    formatCellReference({ col: 2, row: 3, absCol: true, absRow: false }),
    coordKey({ col: 1, row: 5 }),
    range,
    range ? [...iterateRange(range)] : [],
  ],
  values: [
    toNumber('42.5'),
    toNumber(true),
    toNumber('nope'),
    toStringValue(12.0),
    toStringValue(true),
    toBoolean(1),
    toBoolean(0),
    compareValues('abc', 'ABC'),
    compareValues(2, 10),
    dateToSerial(new Date(Date.UTC(2026, 3, 1))),
    serialToDate(dateToSerial(new Date(Date.UTC(2026, 3, 1)))).toISOString(),
    isError(makeError('#DIV/0!')),
  ],
  tokens: tokenize('=SUM(A1:A3)+10').map((t) => ({ kind: t.kind, value: t.value })),
  deps: collectReferences(parseFormula('=A1+SUM(B1:B2)')),
  topo: { order: rawTopo.order, cycle: [...rawTopo.cycle].sort() },
  topoCycle: { order: rawTopoCycle.order, cycle: [...rawTopoCycle.cycle].sort() },
  directEval: evaluate(parseFormula('=10+2*3-4/2'), () => null),
  cells: Object.fromEntries(
    [
      'B1',
      'B2',
      'B3',
      'C1',
      'C2',
      'C3',
      'D1',
      'D2',
      'D3',
      'E1',
      'E2',
      'E3',
      'F1',
      'F2',
      'G1',
      'G2',
      'G3',
      'H1',
      'H2',
      'H3',
    ].map((ref) => [ref, sheet.getValue(ref)]),
  ),
  customEval,
}

// --- 2. qr-code ---
const matrix = buildMatrix('https://molecule.dev', 'M', 2)
const svgOut = await generateQrCode('https://molecule.dev', {
  format: 'svg',
  size: 200,
  margin: 2,
  errorCorrection: 'M',
  fgColor: '#112233',
  bgColor: '#fff',
})
const pngOut = await generateQrCode('https://molecule.dev', { format: 'png', size: 120, margin: 2 })
const dataUrlOut = await generateQrCode('https://molecule.dev', {
  format: 'dataUrl',
  size: 160,
  margin: 1,
})

async function runQrHandler(handler, req) {
  const out = { status: null, headers: {}, body: null }
  await handler(req, {
    setHeader(n, v) {
      out.headers[n] = v
    },
    setStatus(s) {
      out.status = s
    },
    sendBuffer(b) {
      out.body = { byteLength: b.byteLength, pngMagic: b.subarray(0, 8).toString('hex') }
    },
    sendText(t) {
      out.body = t
    },
    sendJson(j) {
      out.body = j
    },
  })
  return out
}

let badColorErr = null
try {
  parseColor('bad-color')
} catch (e) {
  badColorErr = e.message
}

const qrHandler = createQrCodeHandler({ defaultFormat: 'svg', defaultSize: 180, maxSize: 500 })
const qrCode = {
  contentTypes: { svg: SVG_CONTENT_TYPE, png: PNG_CONTENT_TYPE },
  colors: [parseColor('#f0a'), parseColor('#112233'), badColorErr],
  matrixInfo: {
    moduleCount: matrix.moduleCount,
    margin: matrix.margin,
    pathLen: buildSvgPath(matrix).length,
  },
  svgMeta: {
    startsSvg: svgOut.startsWith('<svg '),
    hasViewBox: svgOut.includes(
      `viewBox="0 0 ${matrix.moduleCount + 4} ${matrix.moduleCount + 4}"`,
    ),
    hasFg: svgOut.includes('fill="#112233"'),
    hasBg: svgOut.includes('fill="#fff"'),
  },
  pngMeta: {
    magic: pngOut.subarray(0, 8).toString('hex'),
    width: pngOut.readUInt32BE(16),
    height: pngOut.readUInt32BE(20),
  },
  dataUrlPrefix: dataUrlOut.slice(0, 26),
  handlerMissing: await runQrHandler(qrHandler, { params: { value: '' }, query: {} }),
  handlerSvg: await runQrHandler(qrHandler, {
    params: { value: 'hello' },
    query: { format: 'svg', size: '150' },
  }),
  handlerPng: await runQrHandler(qrHandler, {
    params: { value: 'hello' },
    query: { format: 'png', size: '100' },
  }),
  handlerBadSize: await runQrHandler(qrHandler, {
    params: { value: 'hello' },
    query: { size: '9999' },
  }),
  handlerBadFormat: await runQrHandler(qrHandler, {
    params: { value: 'hello' },
    query: { format: 'bmp' },
  }),
  renderDirectWidth: renderPng(matrix, {
    size: 100,
    fgColor: '#000',
    bgColor: '#fff',
  }).readUInt32BE(16),
  renderDirectSvgLen: renderSvg(matrix, { size: 100, fgColor: '#000', bgColor: '#fff' }).length,
}

// --- 3. openapi ---
const itemZod = z.object({
  name: z.string().min(2),
  count: z.number().int().min(1),
  tag: z.enum(['a', 'b']).optional(),
})
const itemJsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 2 },
    count: { type: 'integer', minimum: 1 },
    tag: { type: 'string', enum: ['a', 'b'] },
  },
  required: ['name', 'count'],
  additionalProperties: false,
}
const doc = defineOpenApi({
  info: { title: 'Test API', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com' }],
  components: {
    schemas: {
      Err: { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] },
    },
  },
})
const postRoute = {
  method: 'post',
  path: '/items/:itemId',
  summary: 'Create item',
  tags: ['items'],
  request: {
    params: {
      type: 'object',
      properties: { itemId: { type: 'string', minLength: 3 } },
      required: ['itemId'],
    },
    query: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        dryRun: { type: 'boolean' },
      },
    },
    body: itemJsonSchema,
  },
  response: {
    201: { description: 'Created', body: itemJsonSchema },
    400: { description: 'Bad', body: { $ref: '#/components/schemas/Err' } },
  },
}
const postOp = routeToOperation(postRoute)
annotateOperation(postRoute, postOp, doc)
addRouteToDoc(doc, postRoute, postOp)
const extraRoute = {
  method: 'get',
  path: '/health',
  summary: 'Health',
  response: { 200: { description: 'OK' } },
}
addRouteToDoc(doc, extraRoute, routeToOperation(extraRoute))
const openApiHandler = createOpenApiHandler(doc, { pretty: true })
const handlerCapture = { status: null, headers: {}, body: null }
openApiHandler(
  { method: 'GET' },
  {
    setHeader(n, v) {
      handlerCapture.headers[n] = v
    },
    status(s) {
      handlerCapture.status = s
      return this
    },
    send(t) {
      handlerCapture.body = JSON.parse(t)
    },
  },
)

const openapi = {
  normalizePaths: [normalizePath('/items/:id'), normalizePath('users/:userId/posts/:postId')],
  schemaChecks: {
    zodIsZod: isZodSchema(itemZod),
    jsonIsJson: isJsonSchema({ type: 'string' }),
    refResolved: resolveRef(doc, '#/components/schemas/Err'),
    convertedKeys: Object.keys(zodToJsonSchema(itemZod).properties).sort(),
  },
  doc: JSON.parse(JSON.stringify(doc)),
  validReq: validateRequest(postOp, {
    params: { itemId: 'abc' },
    query: { limit: 10, dryRun: true },
    body: { name: 'Widget', count: 3, tag: 'a' },
  }),
  invalidReq: validateRequest(postOp, {
    params: { itemId: 'x' },
    query: { limit: 999 },
    body: { name: 'a', count: 0 },
  }),
  handlerCapture,
}

// --- 4. link-preview ---
const sampleHtml = `<!doctype html><html><head>
  <title>Fallback Title</title>
  <meta property="og:title" content="OG Title" />
  <meta property="og:description" content="OG Description" />
  <meta property="og:image" content="/images/hero.png" />
  <meta property="og:site_name" content="Example Site" />
  <meta property="og:type" content="article" />
  <link rel="canonical" href="/posts/42" />
  <link rel="icon" href="/favicon.ico" />
  <link rel="alternate" type="application/json+oembed" href="/oembed?url=42" />
</head><body></body></html>`

const fakePublicDns = async () => [{ address: '93.184.216.34' }]
const fakeLpFetch = async (url) => {
  if (url === 'https://example.com/old') {
    return new Response('', { status: 301, headers: { location: '/article' } })
  }
  return new Response(sampleHtml, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}
const lpCacheMap = new Map()
const lpCache = {
  get: (k) => lpCacheMap.get(k),
  set: (k, v) => lpCacheMap.set(k, v),
}

let lpBlockedErr = null
try {
  lpValidateUrl('http://127.0.0.1/secret', false)
} catch (e) {
  lpBlockedErr = { code: e.code, message: e.message }
}
let lpProtoErr = null
try {
  lpValidateUrl('ftp://example.com/file', false)
} catch (e) {
  lpProtoErr = { code: e.code, message: e.message }
}

const linkPreview = {
  userAgent: LP_UA,
  ssrf: {
    v4Private: [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '93.184.216.34',
    ].map(isPrivateIPv4),
    v6Private: [
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
    ].map(isPrivateIPv6),
    addrPrivate: ['127.0.0.1', '::1', '93.184.216.34'].map(isPrivateAddress),
    hostPrivate: ['localhost', 'foo.local', 'bar.internal', 'example.com'].map(isPrivateHost),
    ipLiteral: ['127.0.0.1', '[::1]', 'example.com'].map(isIpLiteral),
    blockedPrivate: await isHostBlocked('127.0.0.1', fakePublicDns),
    blockedPublic: await isHostBlocked('example.com', fakePublicDns),
  },
  resolvedUrls: [
    resolveUrl('/images/hero.png', 'https://example.com/posts/1'),
    resolveUrl('javascript:alert(1)', 'https://example.com/'),
    resolveUrl('https://cdn.example.com/a.png', 'https://example.com/'),
  ],
  parsed: parseHtml(sampleHtml, 'https://example.com/article'),
  fetched: await fetchHtml('https://example.com/old', {
    fetch: fakeLpFetch,
    allowPrivateNetworks: true,
  }),
  preview: await getLinkPreview('https://example.com/old', {
    fetch: fakeLpFetch,
    allowPrivateNetworks: true,
    cache: lpCache,
  }),
  errors: { blocked: lpBlockedErr, proto: lpProtoErr },
}

// --- 5. oembed ---
const fakeOembedFetch = async (url) => {
  if (url.startsWith('https://www.youtube.com/oembed')) {
    return new Response(
      JSON.stringify({
        type: 'video',
        version: '1.0',
        title: 'Demo Video',
        width: '640',
        height: 360,
        html: '<iframe src="https://www.youtube.com/embed/abc" width="640" height="360" onclick="evil()"></iframe><script>alert(1)</script>',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  if (url === 'https://blog.example.com/post') {
    return new Response(
      '<html><head><link rel="alternate" type="application/json+oembed" href="/api/oembed.json" /></head></html>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    )
  }
  if (url.startsWith('https://blog.example.com/api/oembed.json')) {
    return new Response(
      JSON.stringify({
        type: 'rich',
        version: '1.0',
        title: 'Discovered Card',
        html: '<p>Hello <a href="javascript:bad()">x</a></p>',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  return new Response('Not Found', { status: 404 })
}

const ytProv = findProvider('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
const oembedOut = {
  userAgent: OEMBED_UA,
  providerCount: builtinProviders.length,
  matches: [
    'https://www.youtube.com/watch?v=abc',
    'https://youtu.be/abc',
    'https://vimeo.com/12345',
    'https://x.com/user/status/99',
    'https://open.spotify.com/track/123',
    'https://codepen.io/a/pen/b',
    'https://example.com/nothing',
  ].map((u) => findProvider(u)?.name ?? null),
  builtEndpoint: ytProv
    ? buildProviderEndpoint(ytProv, 'https://www.youtube.com/watch?v=abc', 640, 360)
    : null,
  discovered: discoverOembedUrl(sampleHtml, 'https://example.com/article'),
  sanitized: [
    sanitizeHtml(
      '<iframe src="https://player.vimeo.com/video/1" width="640" onclick="x()"></iframe><script>evil()</script>',
    ),
    sanitizeHtml('<iframe src="javascript:alert(1)"></iframe>'),
    sanitizeHtml('<a href="https://example.com" onmouseover="bad()">ok</a>'),
  ],
  ytResult: await oembed('https://www.youtube.com/watch?v=abc', {
    fetch: fakeOembedFetch,
    allowPrivateNetworks: true,
    maxWidth: 640,
  }),
  discoveredResult: await oembed('https://blog.example.com/post', {
    fetch: fakeOembedFetch,
    allowPrivateNetworks: true,
    maxHeight: 400,
  }),
}

// --- 6. imap ---
const rawHeaders =
  'From: Alice <alice@example.com>\r\nSubject: =?UTF-8?B?SGVsbG8gV29ybGQ=?=\r\n folded line\r\nX-Custom: one\r\nX-Custom: two\r\n\r\n'
const bodyTree = {
  type: 'multipart/mixed',
  childNodes: [
    {
      type: 'multipart/alternative',
      childNodes: [
        { type: 'text/plain', size: 12, parameters: { charset: 'utf-8' } },
        { type: 'text/html', size: 24, parameters: { charset: 'utf-8' } },
      ],
    },
    {
      type: 'application/pdf',
      disposition: 'attachment',
      dispositionParameters: { filename: 'report.pdf' },
      size: 2048,
    },
  ],
}
const flatParts = flattenBodyStructure(bodyTree)
const sampleMsg = {
  uid: 42,
  flags: new Set(['\\Seen', '$Important']),
  envelope: {
    messageId: '<msg-42@example.com>',
    subject: 'Hello',
    from: [{ name: 'Alice', address: 'alice@example.com' }],
    to: [{ address: 'bob@example.com' }],
    date: new Date('2026-04-01T12:00:00.000Z'),
  },
  bodyStructure: bodyTree,
  headers: Buffer.from('From: alice@example.com\r\nSubject: Hello\r\n\r\n'),
}
const mockDriver = {
  async connect() {},
  async logout() {},
  async list() {
    return [
      {
        path: 'INBOX',
        name: 'INBOX',
        delimiter: '/',
        flags: new Set(['\\HasNoChildren']),
        specialUse: '\\Inbox',
      },
    ]
  },
  async mailboxOpen() {},
  async search() {
    return [42]
  },
  async fetchAll() {
    return [sampleMsg]
  },
  async fetchOne() {
    return sampleMsg
  },
  async downloadMany() {
    return {
      '1.1.1': {
        content: Buffer.from('Hi Bob!'),
        meta: { contentType: 'text/plain', charset: 'utf-8' },
      },
      '1.1.2': {
        content: Buffer.from('<p>Hi Bob!</p>'),
        meta: { contentType: 'text/html', charset: 'utf-8' },
      },
      1.2: {
        content: Buffer.from('%PDF-1.4'),
        meta: { contentType: 'application/pdf', filename: 'report.pdf' },
      },
    }
  },
  async messageFlagsAdd() {},
  async messageFlagsRemove() {},
  async messageMove() {},
  async messageDelete() {},
}
const client = await connectImap(
  { host: 'imap.example.com', port: 993, secure: true, auth: { user: 'u', pass: 'p' } },
  { factory: () => mockDriver },
)
const folders = await client.listFolders()
const messages = await client.listMessages({ folder: 'INBOX', limit: 10 })
const fullMsg = await client.fetchMessage(42)
await client.disconnect()

const imap = {
  headers: parseHeaders(rawHeaders),
  flatParts,
  classifications: flatParts.map((p) => ({
    part: p.part,
    text: classifyTextPart(p) ?? null,
    attach: isAttachmentPart(p),
  })),
  hasAttachments: detectHasAttachments(bodyTree),
  normalized: {
    addresses: normalizeAddresses([
      { name: 'Alice', address: 'alice@example.com' },
      { name: 'NoAddr' },
    ]),
    date: normalizeDate('2026-04-01T12:00:00Z'),
    flags: normalizeFlags(new Set(['\\Seen', '\\Flagged'])),
    subject: normalizeSubject('  Re: Test  '),
    folder: normalizeFolder({
      path: 'INBOX/Sub',
      name: 'Sub',
      delimiter: '/',
      flags: new Set(['\\NoInferiors']),
    }),
    envelope: normalizeEnvelope({
      messageId: '<1@x>',
      subject: 'Hi',
      from: [{ name: 'A', address: 'a@x.com' }],
      date: new Date('2026-04-01T12:00:00Z'),
    }),
  },
  client: {
    folders,
    messages,
    fullMsg: {
      ...fullMsg,
      attachments: fullMsg.attachments.map((a) => ({
        ...a,
        content: Buffer.from(a.content).toString('utf8'),
      })),
    },
  },
}

console.log(
  JSON.stringify({ formulaEngine, qrCode, openapi, linkPreview, oembed: oembedOut, imap }),
)
