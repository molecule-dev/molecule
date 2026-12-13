import {
  classifyTextPart,
  connectImap,
  detectHasAttachments,
  flattenBodyStructure,
  ImapError,
  isAttachmentPart,
  normalizeAddresses,
  normalizeDate,
  normalizeEnvelope,
  normalizeFlags,
  normalizeFolder,
  normalizeSubject,
  parseHeaders,
} from '@molecule/api-imap'
import {
  getLinkPreview,
  isHostBlocked as lpIsHostBlocked,
  isPrivateHost as lpIsPrivateHost,
  LinkPreviewError,
  parseHtml,
  resolveUrl,
} from '@molecule/api-link-preview'
import {
  buildProviderEndpoint,
  builtinProviders,
  discoverOembedUrl,
  findProvider,
  isHostBlocked as oeIsHostBlocked,
  isPrivateHost as oeIsPrivateHost,
  oembed,
  OEmbedError,
  sanitizeHtml,
} from '@molecule/api-oembed'
import {
  getProxyAgent,
  getProxyAgents,
  getProxyUrl,
  resetProxyAgents,
  shouldProxy,
} from '@molecule/api-proxy-agent'
import { buildTransportOptions, connectSmtp, SmtpError } from '@molecule/api-smtp'

const kind = process.argv[2]

async function captureErr(fn) {
  try {
    await fn()
    return null
  } catch (err) {
    return {
      code: err && typeof err === 'object' && 'code' in err ? (err.code ?? null) : null,
      responseCode:
        err && typeof err === 'object' && 'responseCode' in err ? (err.responseCode ?? null) : null,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

function makeResponse(status, body, headers = {}) {
  const normalized = new Map()
  for (const [k, v] of Object.entries(headers)) {
    normalized.set(k.toLowerCase(), v)
  }
  const bytes = new TextEncoder().encode(body)
  return {
    status,
    headers: {
      get(name) {
        return normalized.get(name.toLowerCase()) ?? null
      },
    },
    body: {
      getReader() {
        let done = false
        return {
          async read() {
            if (done) return { done: true, value: undefined }
            done = true
            return { done: false, value: bytes }
          },
          async cancel() {
            done = true
          },
        }
      },
    },
    async text() {
      return body
    },
  }
}

if (kind === 'imap') {
  const rawHeaders =
    'From: Alice <alice@example.com>\r\n' +
    'Subject: Folded\r\n' +
    '  subject\r\n' +
    '\tline\r\n' +
    'Received: hop-1\r\n' +
    'Received: hop-2\r\n' +
    'X-Custom: val:with:colons\r\n' +
    'BadLineWithoutColon\r\n'

  const bodyStructure = {
    childNodes: [
      {
        childNodes: [
          { part: '1.1', type: 'TEXT/PLAIN', size: 12 },
          { part: '1.2', type: 'text/html', size: 28 },
        ],
      },
      {
        part: '2',
        type: 'image/png',
        id: '<logo@example.com>',
        disposition: 'inline',
        size: 4,
      },
      {
        part: '3',
        type: 'application/pdf',
        disposition: 'ATTACHMENT',
        dispositionParameters: { filename: 'report.pdf' },
        size: 9,
      },
      {
        part: '4',
        type: 'text/plain',
        parameters: { name: 'notes.txt' },
        size: 5,
      },
    ],
  }

  const flattened = flattenBodyStructure(bodyStructure)
  const classified = flattened.map((p) => classifyTextPart(p) ?? null)
  const attFlags = flattened.map((p) => isAttachmentPart(p))

  const pure = {
    headers: parseHeaders(rawHeaders),
    emptyHeaders: parseHeaders(undefined),
    flattened,
    classified,
    attFlags,
    hasAttachmentsTrue: detectHasAttachments(bodyStructure),
    hasAttachmentsInlineOnly: detectHasAttachments({
      part: '1',
      type: 'image/png',
      disposition: 'inline',
      dispositionParameters: { filename: 'inline.png' },
    }),
    addresses: normalizeAddresses([
      { name: 'Alice', address: 'alice@example.com' },
      { address: 'bob@example.com' },
      { name: 'NoAddr' },
    ]),
    dates: {
      iso: normalizeDate('2026-05-01T12:30:00Z').toISOString(),
      invalid: normalizeDate('not-a-date').toISOString(),
      missing: normalizeDate(undefined).toISOString(),
    },
    flags: normalizeFlags(new Set(['\\Seen', '\\Flagged'])),
    folders: [
      normalizeFolder({ path: 'INBOX', delimiter: '/', subscribed: true }),
      normalizeFolder({ path: '[Gmail].Sent Mail', delimiter: '.', specialUse: '\\Sent' }),
      normalizeFolder({ path: 'Archive/2026', name: 'Year 2026', delimiter: '/' }),
    ],
    subjects: [normalizeSubject('  Hello World  '), normalizeSubject(undefined)],
    envelope: (() => {
      const e = normalizeEnvelope({
        from: [{ name: 'Alice', address: 'alice@example.com' }],
        to: [{ address: 'bob@example.com' }],
        cc: [{ address: 'carol@example.com' }],
        subject: ' Test ',
        date: '2026-05-01T12:30:00Z',
      })
      return { ...e, date: e.date.toISOString() }
    })(),
  }

  // Mock driver workflow
  const authErr = await captureErr(() =>
    connectImap(
      { host: 'imap.example.com', port: 993, secure: true, auth: { user: 'u', pass: 'bad' } },
      {
        factory: () => ({
          async connect() {
            const e = new Error('Invalid credentials')
            e.authenticationFailed = true
            throw e
          },
          async logout() {},
          close() {},
          async list() {
            return []
          },
          async mailboxOpen() {},
          async search() {
            return []
          },
          async fetchOne() {
            return false
          },
          async fetchAll() {
            return []
          },
          async messageFlagsAdd() {
            return true
          },
          async messageFlagsRemove() {
            return true
          },
          async messageMove() {},
          async messageDelete() {
            return true
          },
          async downloadMany() {
            return {}
          },
        }),
      },
    ),
  )

  const connErr = await captureErr(() =>
    connectImap(
      { host: 'imap.example.com', port: 993, auth: { user: 'u', accessToken: 'tok' } },
      {
        factory: () => ({
          async connect() {
            throw new Error('ECONNREFUSED')
          },
          async logout() {},
          close() {},
          async list() {
            return []
          },
          async mailboxOpen() {},
          async search() {
            return []
          },
          async fetchOne() {
            return false
          },
          async fetchAll() {
            return []
          },
          async messageFlagsAdd() {
            return true
          },
          async messageFlagsRemove() {
            return true
          },
          async messageMove() {},
          async messageDelete() {
            return true
          },
          async downloadMany() {
            return {}
          },
        }),
      },
    ),
  )

  const calls = []
  let closeCalled = 0
  const driver = {
    async connect() {
      calls.push(['connect'])
    },
    async logout() {
      calls.push(['logout'])
      throw new Error('socket already closing')
    },
    close() {
      closeCalled++
      calls.push(['close'])
    },
    async list() {
      return [
        { path: 'INBOX', delimiter: '/', subscribed: true },
        { path: 'Archive', delimiter: '/', specialUse: '\\Archive', subscribed: true },
      ]
    },
    async mailboxOpen(path) {
      calls.push(['mailboxOpen', path])
      if (path === 'Missing') {
        const e = new Error('Mailbox does not exist')
        e.serverResponseCode = 'NONEXISTENT'
        throw e
      }
    },
    async search(query, opts) {
      calls.push(['search', query.text ?? null, Boolean(query.since), Boolean(opts?.uid)])
      return [105, 101, 103, 102, 104]
    },
    async fetchAll(range) {
      calls.push(['fetchAll', range])
      return range.map((uid) => ({
        uid,
        envelope: {
          from: [{ name: 'Sender', address: `s${uid}@example.com` }],
          to: [{ address: 'me@example.com' }],
          subject: `Msg ${uid}`,
          date: '2026-05-02T10:00:00Z',
        },
        flags: uid % 2 === 0 ? new Set(['\\Seen']) : [],
        bodyStructure: uid === 104 ? bodyStructure : { part: '1', type: 'text/plain', size: 10 },
      }))
    },
    async fetchOne(seq) {
      if (seq === '999') return false
      return {
        uid: Number(seq),
        envelope: {
          from: [{ name: 'Alice', address: 'alice@example.com' }],
          to: [{ address: 'me@example.com' }],
          cc: [],
          subject: 'Full Message',
          date: '2026-05-02T10:00:00Z',
        },
        bodyStructure,
        headers: rawHeaders,
      }
    },
    async downloadMany(uid, parts) {
      calls.push(['downloadMany', uid, parts])
      return {
        1.1: { meta: { charset: 'iso-8859-1' }, content: new Uint8Array([0x63, 0x61, 0x66, 0xe9]) },
        1.2: { meta: { charset: 'utf-8' }, content: new TextEncoder().encode('<p>Hello</p>') },
        2: { meta: { contentType: 'image/png' }, content: new Uint8Array([1, 2, 3, 4]) },
        3: {
          meta: { filename: 'report.pdf', contentType: 'application/pdf' },
          content: new TextEncoder().encode('PDF-BYTES'),
        },
        4: { meta: { contentType: 'text/plain' }, content: new TextEncoder().encode('notes') },
      }
    },
    async messageFlagsAdd(range, flags) {
      calls.push(['flagsAdd', range, flags])
      return true
    },
    async messageFlagsRemove(range, flags) {
      calls.push(['flagsRemove', range, flags])
      return true
    },
    async messageMove(range, dest) {
      calls.push(['move', range, dest])
      if (dest === 'Ghost') {
        const e = new Error('No such mailbox')
        throw e
      }
    },
    async messageDelete(range) {
      calls.push(['delete', range])
      return true
    },
  }

  const client = await connectImap(
    {
      host: 'imap.example.com',
      port: 993,
      secure: true,
      auth: { user: 'me@example.com', pass: 'pw' },
    },
    { factory: () => driver },
  )
  const folders = await client.listFolders()
  const noFolderErr = await captureErr(() => client.fetchMessage(104))
  const missingFolderErr = await captureErr(() => client.selectFolder('Missing'))
  const listed = (
    await client.listMessages({
      folder: 'INBOX',
      limit: 2,
      offset: 1,
      since: new Date('2026-05-01T00:00:00Z'),
      search: 'Msg',
    })
  ).map((m) => ({ ...m, date: m.date.toISOString() }))
  const full = await client.fetchMessage(104)
  const fullNormalized = {
    ...full,
    date: full.date.toISOString(),
    attachments: full.attachments.map((a) => ({
      ...a,
      content: Buffer.from(a.content).toString('base64'),
    })),
  }
  const notFoundMsgErr = await captureErr(() => client.fetchMessage(999))
  await client.markRead(104)
  await client.markUnread(104)
  await client.moveMessage(104, 'Archive')
  const moveMissingErr = await captureErr(() => client.moveMessage(104, 'Ghost'))
  await client.deleteMessage(104)
  await client.disconnect()
  await client.disconnect()
  const afterDisconnectErr = await captureErr(() => client.listFolders())

  console.log(
    JSON.stringify({
      pure,
      authErr: { code: authErr.code, isImapError: true },
      connErr: { code: connErr.code, message: connErr.message },
      folders,
      noFolderErr: { code: noFolderErr.code, message: noFolderErr.message },
      missingFolderErr: { code: missingFolderErr.code, message: missingFolderErr.message },
      listed,
      full: fullNormalized,
      notFoundMsgErr: { code: notFoundMsgErr.code, message: notFoundMsgErr.message },
      moveMissingErr: { code: moveMissingErr.code, message: moveMissingErr.message },
      afterDisconnectErr: { code: afterDisconnectErr.code, message: afterDisconnectErr.message },
      calls,
      closeCalled,
      errorClassCheck: new ImapError('protocol-error', 'x').code,
    }),
  )
} else if (kind === 'link-preview') {
  const hostChecks = Object.fromEntries(
    [
      'localhost',
      'sub.localhost',
      'printer.local',
      'api.internal',
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '172.32.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '198.18.0.1',
      '224.0.0.1',
      '::1',
      'fe80::1',
      'fc00::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:93.184.216.34',
      '93.184.216.34',
      'example.com',
    ].map((h) => [h, lpIsPrivateHost(h)]),
  )

  const dnsChecks = {
    publicRecord: await lpIsHostBlocked('pub.example', async () => [
      { address: '93.184.216.34', family: 4 },
    ]),
    privateRecord: await lpIsHostBlocked('rebind.example', async () => [
      { address: '10.0.0.1', family: 4 },
    ]),
    mixedRecords: await lpIsHostBlocked('mixed.example', async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.0.1', family: 4 },
    ]),
    emptyRecords: await lpIsHostBlocked('empty.example', async () => []),
    throwingLookup: await lpIsHostBlocked('err.example', async () => {
      throw new Error('NXDOMAIN')
    }),
  }

  const ogHtml = `<!doctype html><html><head>
    <meta property="og:title" content="Rock &amp; Roll &quot;News&quot;" />
    <meta content="Story &amp; summary &#39;here&#39;" property="og:description" />
    <meta property="og:image" content="/img/hero.png" />
    <meta property="og:site_name" content="Daily Rock" />
    <meta property="og:type" content="article" />
    <link rel="alternate" type="application/json+oembed" href="/oembed?id=42&amp;fmt=json" />
  </head><body><h1>Ignored</h1></body></html>`

  const fallbackHtml = `<html><head>
    <title>Fallback Title</title>
    <meta name="description" content="Meta description" />
    <meta name="twitter:image:src" content="https://93.184.216.34/card.jpg" />
  </head><body></body></html>`

  const parsedOg = parseHtml(ogHtml, 'https://93.184.216.34/posts/1')
  const parsedFallback = parseHtml(fallbackHtml, 'https://93.184.216.34/fallback')
  const resolvedUrls = {
    rel: resolveUrl('/a/b.png', 'https://93.184.216.34/dir/page') ?? null,
    abs: resolveUrl('https://93.184.216.34/x.png', 'https://93.184.216.34/dir/page') ?? null,
    empty: resolveUrl('', 'https://93.184.216.34/dir/page') ?? null,
  }

  let fetchCount = 0
  const capturedAgents = []
  const cacheMap = new Map()
  const cache = {
    async get(key) {
      return cacheMap.get(key)
    },
    async set(key, value) {
      cacheMap.set(key, value)
    },
  }
  const mockFetch = async (url, init) => {
    fetchCount++
    capturedAgents.push(init?.headers?.['user-agent'] ?? null)
    if (url === 'https://93.184.216.34/start') {
      return makeResponse(302, '', { location: '/posts/1' })
    }
    if (url === 'https://93.184.216.34/posts/1') {
      return makeResponse(200, ogHtml, { 'content-type': 'text/html; charset=utf-8' })
    }
    if (url === 'https://93.184.216.34/redir-private') {
      return makeResponse(302, '', { location: 'http://127.0.0.1/admin' })
    }
    if (url === 'https://93.184.216.34/loop1') {
      return makeResponse(302, '', { location: '/loop2' })
    }
    if (url === 'https://93.184.216.34/loop2') {
      return makeResponse(302, '', { location: '/loop3' })
    }
    if (url === 'https://93.184.216.34/pdf') {
      return makeResponse(200, '%PDF-1.7', { 'content-type': 'application/pdf' })
    }
    return makeResponse(404, 'Not Found', { 'content-type': 'text/html' })
  }

  const fetched = await getLinkPreview('https://93.184.216.34/start', {
    fetch: mockFetch,
    userAgent: 'TestBot/1.0',
    cache,
  })
  const cachedHit = await getLinkPreview('https://93.184.216.34/start', {
    fetch: mockFetch,
    userAgent: 'TestBot/1.0',
    cache,
  })

  const errors = {
    invalidUrl: await captureErr(() => getLinkPreview('not a url', { fetch: mockFetch })),
    badProto: await captureErr(() => getLinkPreview('ftp://93.184.216.34/x', { fetch: mockFetch })),
    privateIp: await captureErr(() =>
      getLinkPreview('http://127.0.0.1/secret', { fetch: mockFetch }),
    ),
    privateRedirect: await captureErr(() =>
      getLinkPreview('https://93.184.216.34/redir-private', { fetch: mockFetch }),
    ),
    tooManyRedirects: await captureErr(() =>
      getLinkPreview('https://93.184.216.34/loop1', { fetch: mockFetch, maxRedirects: 1 }),
    ),
    badContentType: await captureErr(() =>
      getLinkPreview('https://93.184.216.34/pdf', { fetch: mockFetch }),
    ),
    httpError: await captureErr(() =>
      getLinkPreview('https://93.184.216.34/missing', { fetch: mockFetch }),
    ),
  }

  console.log(
    JSON.stringify({
      hostChecks,
      dnsChecks,
      parsedOg,
      parsedFallback,
      resolvedUrls,
      fetched,
      cachedHit,
      fetchCount,
      capturedAgents,
      errors,
      errorClassCheck: new LinkPreviewError('invalid-url', 'x', 'u').code,
    }),
  )
} else if (kind === 'oembed') {
  const providerMatches = {
    builtinCount: builtinProviders.length,
    youtube: findProvider('https://www.youtube.com/watch?v=abc123')?.name ?? null,
    youtuBe: findProvider('https://youtu.be/abc123')?.name ?? null,
    vimeo: findProvider('https://vimeo.com/123456')?.name ?? null,
    x: findProvider('https://x.com/alice/status/999')?.name ?? null,
    soundcloud: findProvider('https://soundcloud.com/artist/track')?.name ?? null,
    spotify: findProvider('https://open.spotify.com/track/xyz')?.name ?? null,
    codepen: findProvider('https://codepen.io/alice/pen/abc')?.name ?? null,
    unknown: findProvider('https://93.184.216.34/page')?.name ?? null,
    endpoint: buildProviderEndpoint(
      { name: 'Custom', match: /.*/, endpoint: 'https://93.184.216.34/oembed?format=json' },
      'https://93.184.216.34/v/1',
      640,
      360,
    ),
  }

  const discovery = {
    found:
      discoverOembedUrl(
        '<html><head><link rel="alternate" type="application/json+oembed" href="/api/oembed?id=7&amp;fmt=json" /></head></html>',
        'https://93.184.216.34/post/7',
      ) ?? null,
    missing:
      discoverOembedUrl(
        '<html><head><title>Plain</title></head></html>',
        'https://93.184.216.34/',
      ) ?? null,
  }

  const sanitized = sanitizeHtml(
    '<iframe src="https://player.example/1" onload="evil()"></iframe>' +
      '<script>alert(1)</script><script src="x.js"/>' +
      '<a href="javascript:alert(1)" onclick=\'boom()\' onmouseover=bad>Link</a>' +
      '<img src=javascript:evil() />',
  )

  let fetchCalls = 0
  const cacheMap = new Map()
  const cache = {
    async get(k) {
      return cacheMap.get(k)
    },
    async set(k, v) {
      cacheMap.set(k, v)
    },
  }
  const mockFetch = async (url) => {
    fetchCalls++
    if (url.startsWith('https://93.184.216.34/oembed-provider')) {
      return makeResponse(
        200,
        JSON.stringify({
          type: 'rich',
          version: '1.0',
          title: 'Provider Embed',
          provider_name: 'CustomBox',
          html: '<div onclick="bad()">Hi</div><script>x()</script>',
          width: '500',
          height: '300',
          cache_age: '300',
        }),
        { 'content-type': 'application/json' },
      )
    }
    if (url === 'https://93.184.216.34/discover-page') {
      return makeResponse(
        200,
        '<html><head><link rel="alternate" type="application/json+oembed" href="/oembed-discovered?id=1" /></head></html>',
        { 'content-type': 'text/html' },
      )
    }
    if (url.startsWith('https://93.184.216.34/oembed-discovered')) {
      return makeResponse(
        200,
        JSON.stringify({
          type: 'photo',
          version: '1.0',
          title: 'Discovered Photo',
          url: 'https://93.184.216.34/p.jpg',
          width: 800,
          height: 600,
        }),
        { 'content-type': 'application/json; charset=utf-8' },
      )
    }
    if (url === 'https://93.184.216.34/no-link') {
      return makeResponse(200, '<html><head><title>None</title></head></html>', {
        'content-type': 'text/html',
      })
    }
    if (url === 'https://93.184.216.34/bad-json-page') {
      return makeResponse(
        200,
        '<html><head><link rel="alternate" type="application/json+oembed" href="/bad-json" /></head></html>',
        { 'content-type': 'text/html' },
      )
    }
    if (url === 'https://93.184.216.34/bad-json') {
      return makeResponse(200, 'not-json', { 'content-type': 'application/json' })
    }
    if (url === 'https://93.184.216.34/bad-type-page') {
      return makeResponse(
        200,
        '<html><head><link rel="alternate" type="application/json+oembed" href="/bad-type" /></head></html>',
        { 'content-type': 'text/html' },
      )
    }
    if (url === 'https://93.184.216.34/bad-type') {
      return makeResponse(200, '{"type":"bogus"}', { 'content-type': 'application/json' })
    }
    if (url === 'https://93.184.216.34/redir-private') {
      return makeResponse(302, '', { location: 'http://127.0.0.1/secret' })
    }
    return makeResponse(502, 'Bad Gateway', { 'content-type': 'text/html' })
  }

  const fromProvider = await oembed('https://93.184.216.34/video/1', {
    fetch: mockFetch,
    cache,
    maxWidth: 500,
    providers: [
      {
        name: 'CustomBox',
        match: /^https:\/\/93\.184\.216\.34\/video\//,
        endpoint: 'https://93.184.216.34/oembed-provider',
      },
    ],
  })
  const fromCache = await oembed('https://93.184.216.34/video/1', {
    fetch: mockFetch,
    cache,
  })
  const fromDiscovery = await oembed('https://93.184.216.34/discover-page', {
    fetch: mockFetch,
    maxHeight: 400,
  })

  const errors = {
    invalidUrl: await captureErr(() => oembed(':::bad', { fetch: mockFetch })),
    badProto: await captureErr(() => oembed('ftp://93.184.216.34/v', { fetch: mockFetch })),
    privateHost: await captureErr(() => oembed('http://127.0.0.1/v', { fetch: mockFetch })),
    privateRedirect: await captureErr(() =>
      oembed('https://93.184.216.34/redir-private', { fetch: mockFetch }),
    ),
    noEndpoint: await captureErr(() =>
      oembed('https://93.184.216.34/no-link', { fetch: mockFetch }),
    ),
    badJson: await captureErr(() =>
      oembed('https://93.184.216.34/bad-json-page', { fetch: mockFetch }),
    ),
    badType: await captureErr(() =>
      oembed('https://93.184.216.34/bad-type-page', { fetch: mockFetch }),
    ),
    httpError: await captureErr(() => oembed('https://93.184.216.34/502', { fetch: mockFetch })),
  }

  console.log(
    JSON.stringify({
      providerMatches,
      discovery,
      sanitized,
      fromProvider,
      fromCache,
      fromDiscovery,
      fetchCalls,
      ssrfHost: oeIsPrivateHost('169.254.169.254'),
      ssrfDns: await oeIsHostBlocked('rebind.example', async () => [
        { address: '127.0.0.1', family: 4 },
      ]),
      errors,
      errorClassCheck: new OEmbedError('invalid-url', 'x', 'u').code,
    }),
  )
} else if (kind === 'proxy-agent') {
  const PROXY_KEYS = [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy',
  ]
  const saved = {}
  for (const k of PROXY_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }

  const withEnv = (env, fn) => {
    for (const k of PROXY_KEYS) delete process.env[k]
    Object.assign(process.env, env)
    resetProxyAgents()
    try {
      return fn()
    } finally {
      for (const k of PROXY_KEYS) delete process.env[k]
    }
  }

  try {
    const empty = withEnv({}, () => ({
      url: getProxyUrl('https://api.stripe.com/v1') ?? null,
      should: shouldProxy('https://api.stripe.com/v1'),
      agentNull: getProxyAgent('https://api.stripe.com/v1') === undefined,
      agentsNull: getProxyAgents('https://api.stripe.com/v1') === undefined,
    }))

    const routing = withEnv(
      {
        HTTP_PROXY: 'http://proxy-http:3128',
        HTTPS_PROXY: 'http://proxy-https:3129',
        NO_PROXY: 'localhost, .internal.corp, exact.test:8080, 10.0.0.1',
      },
      () => {
        const a1 = getProxyAgent('https://api.stripe.com/v1')
        const a2 = getProxyAgent('https://other.vendor.com/x')
        const a3 = getProxyAgent('https://api.stripe.com/v1', { keepAlive: false })
        const httpsAgents = getProxyAgents('https://api.stripe.com/v1')
        const httpAgents = getProxyAgents('http://api.stripe.com/v1')
        resetProxyAgents()
        const a4 = getProxyAgent('https://api.stripe.com/v1')
        return {
          httpsUrl: getProxyUrl('https://api.stripe.com/v1') ?? null,
          httpUrl: getProxyUrl('http://api.stripe.com/v1') ?? null,
          noProxyLocalhost: getProxyUrl('https://localhost/foo') ?? null,
          noProxySubdomain: getProxyUrl('https://db.internal.corp/q') ?? null,
          noProxyBaseDomain: getProxyUrl('https://internal.corp/q') ?? null,
          noProxyPortMatch: getProxyUrl('http://exact.test:8080/a') ?? null,
          noProxyPortMismatch: getProxyUrl('http://exact.test:9090/a') ?? null,
          noProxyIp: getProxyUrl('http://10.0.0.1/a') ?? null,
          memoizedSame: a1 === a2,
          keepAliveDistinct: a1 !== a3,
          resetCreatesFresh: a1 !== a4,
          httpsAgentsKey: httpsAgents ? Object.keys(httpsAgents) : null,
          httpAgentsKey: httpAgents ? Object.keys(httpAgents) : null,
        }
      },
    )

    const wildcard = withEnv(
      {
        ALL_PROXY: 'http://fallback:8080',
        NO_PROXY: '*',
      },
      () => ({
        url: getProxyUrl('https://example.com') ?? null,
        should: shouldProxy('https://example.com'),
      }),
    )

    const allProxyFallback = withEnv(
      {
        ALL_PROXY: 'http://fallback:8080',
      },
      () => ({
        httpsUrl: getProxyUrl('https://example.com') ?? null,
        httpUrl: getProxyUrl('http://example.com') ?? null,
      }),
    )

    console.log(JSON.stringify({ empty, routing, wildcard, allProxyFallback }))
  } finally {
    for (const k of PROXY_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
} else if (kind === 'smtp') {
  const validationErrors = {
    nullConfig: await captureErr(() => connectSmtp(null)),
    emptyHost: await captureErr(() => connectSmtp({ host: '', port: 587, auth: null })),
    zeroPort: await captureErr(() =>
      connectSmtp({ host: 'smtp.example.com', port: 0, auth: null }),
    ),
    badAuthType: await captureErr(() =>
      connectSmtp({ host: 'smtp.example.com', port: 587, auth: 'bad' }),
    ),
    missingUser: await captureErr(() =>
      connectSmtp({ host: 'smtp.example.com', port: 587, auth: { pass: 'p' } }),
    ),
    missingCred: await captureErr(() =>
      connectSmtp({ host: 'smtp.example.com', port: 587, auth: { user: 'u' } }),
    ),
  }

  const builtOptions = {
    password: buildTransportOptions({
      host: 'smtp.example.com',
      port: 587,
      requireTLS: true,
      auth: { user: 'me@example.com', pass: 'secret-pass' },
    }),
    oauth2: buildTransportOptions({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      connectionTimeoutMs: 5000,
      socketTimeoutMs: 6000,
      greetingTimeoutMs: 7000,
      auth: { user: 'me@gmail.com', accessToken: 'ya29.tok' },
    }),
    noAuth: buildTransportOptions({
      host: '127.0.0.1',
      port: 1025,
      auth: null,
    }),
  }

  const secret = 'SuperSecretPass!99'
  const user = 'me@example.com'
  const b64Plain = Buffer.from(`\0${user}\0${secret}`).toString('base64')
  const b64Raw = Buffer.from(secret).toString('base64')

  let closed = 0
  let verifyMode = 'ok'
  let sendMode = 'ok'
  const client = await connectSmtp(
    { host: 'smtp.example.com', port: 587, auth: { user, pass: secret } },
    {
      createTransport: () => ({
        async verify() {
          if (verifyMode === 'auth') {
            const e = new Error(`535 failed for ${secret}`)
            e.code = 'EAUTH'
            e.responseCode = 535
            throw e
          }
          if (verifyMode === 'conn') {
            const e = new Error(`ECONNREFUSED leaked=${b64Plain}`)
            e.code = 'ECONNREFUSED'
            throw e
          }
          if (verifyMode === 'timeout') {
            const e = new Error('timed out')
            e.code = 'ETIMEDOUT'
            throw e
          }
          if (verifyMode === 'tls') {
            const e = new Error('Server requires STARTTLS first')
            throw e
          }
          if (verifyMode === 'unknown') {
            throw new Error(`unexpected ${b64Raw}`)
          }
        },
        async sendMail() {
          if (sendMode === 'fail') {
            throw new Error(`rejected with ${secret} and ${b64Plain}`)
          }
          return {
            messageId: '<msg-1@example.com>',
            accepted: ['a@example.com', { address: 'b@example.com' }],
            rejected: [{ address: 'bad@example.com' }],
            response: `250 OK echo=${secret} b64=${b64Raw}`,
          }
        },
        close() {
          closed++
        },
      }),
    },
  )

  await client.verify()
  const sent = await client.sendMail({
    from: 'me@example.com',
    to: ['a@example.com', 'b@example.com'],
    subject: 'Hi',
    text: 'Hello',
  })

  verifyMode = 'auth'
  const errAuth = await captureErr(() => client.verify())
  verifyMode = 'conn'
  const errConn = await captureErr(() => client.verify())
  verifyMode = 'timeout'
  const errTimeout = await captureErr(() => client.verify())
  verifyMode = 'tls'
  const errTls = await captureErr(() => client.verify())
  verifyMode = 'unknown'
  const errUnknownVerify = await captureErr(() => client.verify())
  sendMode = 'fail'
  const errSend = await captureErr(() =>
    client.sendMail({ from: 'me@example.com', to: 'a@example.com', subject: 'x', text: 'y' }),
  )

  // Edge case: secret is substring of '[REDACTED]' -> marker becomes ''
  const shortSecretClient = await connectSmtp(
    { host: 'smtp.example.com', port: 587, auth: { user: 'u', pass: 'RED' } },
    {
      createTransport: () => ({
        async verify() {},
        async sendMail() {
          return { messageId: '<m2>', accepted: ['a@b.c'], rejected: [], response: '250 RED ok' }
        },
        close() {},
      }),
    },
  )
  const shortSecretSend = await shortSecretClient.sendMail({
    from: 'u@b.c',
    to: 'a@b.c',
    subject: 's',
    text: 't',
  })

  await client.disconnect()
  await client.disconnect()
  const errAfterDisconnectVerify = await captureErr(() => client.verify())
  const errAfterDisconnectSend = await captureErr(() =>
    client.sendMail({ from: 'me@example.com', to: 'a@example.com', subject: 'x', text: 'y' }),
  )

  console.log(
    JSON.stringify({
      validationErrors,
      builtOptions,
      sent,
      errAuth,
      errConn,
      errTimeout,
      errTls,
      errUnknownVerify,
      errSend,
      shortSecretSend,
      closed,
      errAfterDisconnectVerify,
      errAfterDisconnectSend,
      errorClassCheck: new SmtpError('send-failed', 'x', 550).code,
    }),
  )
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
