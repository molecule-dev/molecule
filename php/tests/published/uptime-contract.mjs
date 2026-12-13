import http from 'node:http'

import { reset } from '@molecule/api-bond'
import {
  deriveProbeStatus,
  getProvider,
  hasProvider,
  ipv6ToBytes,
  isDialable,
  isPublicIpv4,
  isPublicIpv6,
  probe,
  setProvider,
  UPTIME_LIMITS,
  validateProbeSpec,
} from '@molecule/api-uptime'
import { createProvider as createFetchProvider } from '@molecule/api-uptime-fetch'
import {
  createProvider as createMoleculeProvider,
  MONITOR_LIMITS,
  uptimeMoleculeSecretDefinitions,
} from '@molecule/api-uptime-molecule'

const catchMsg = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}

const catchAsync = async (fn) => {
  try {
    return { result: await fn() }
  } catch (e) {
    return { error: e.message, status: e.status ?? null, errorKey: e.errorKey ?? null }
  }
}

const out = { core: {}, fetch: {}, molecule: {} }

// --- PART 1: Core (@molecule/api-uptime) ---
out.core.limits = UPTIME_LIMITS
out.core.initialHas = hasProvider()
out.core.missingErr = catchMsg(() => getProvider())
setProvider({
  async probe(spec) {
    return { status: 'operational', checkedAt: '2026-01-01T00:00:00.000Z', url: spec.url }
  },
})
out.core.hasAfter = hasProvider()
out.core.delegated = await probe({ url: 'https://example.com' })

const ipv4Cases = [
  '93.184.216.34',
  '1.1.1.1',
  '172.15.255.255',
  '172.32.0.1',
  '0.0.0.0',
  '10.0.0.1',
  '127.0.0.1',
  '100.64.0.1',
  '169.254.169.254',
  '172.16.0.1',
  '172.31.255.255',
  '192.168.1.1',
  '192.0.0.1',
  '192.0.2.1',
  '198.18.0.1',
  '198.19.0.1',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '255.255.255.255',
  '256.1.1.1',
  '1.2.3',
  'not-an-ip',
  '',
]
out.core.ipv4 = Object.fromEntries(ipv4Cases.map((ip) => [ip, isPublicIpv4(ip)]))

const ipv6BytesCases = [
  '::1',
  '2001:db8::1',
  '::ffff:7f00:1',
  '::ffff:1.2.3.4',
  'no-colons',
  '1:2:3:4:5:6:7',
  '1::2::3',
]
out.core.ipv6Bytes = Object.fromEntries(ipv6BytesCases.map((ip) => [ip, ipv6ToBytes(ip)]))

const ipv6Cases = [
  '2606:2800:220:1:248:1893:25c8:1946',
  '2620:fe::fe',
  '::ffff:1.1.1.1',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::ffff:a9fe:a9fe',
  '::ffff:10.0.0.1',
  '0:0:0:0:0:ffff:127.0.0.1',
  '::',
  '::1',
  'fe80::1',
  'fc00::1',
  'fd12::1',
  'ff02::1',
  '2001:db8::1',
  '2002::1',
  '64:ff9b::1',
  'fe80::1%eth0',
  '2001::1',
  '0100::1',
]
out.core.ipv6 = Object.fromEntries(ipv6Cases.map((ip) => [ip, isPublicIpv6(ip)]))
out.core.dialable = {
  bothPublic: isDialable([
    { address: '1.1.1.1', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]),
  mixedPrivate: isDialable([
    { address: '1.1.1.1', family: 4 },
    { address: 'fe80::1', family: 6 },
  ]),
}

const specCases = [
  ['null', null],
  ['array', ['https://example.com']],
  ['emptyUrl', { url: '' }],
  ['longUrl', { url: 'https://example.com/' + 'a'.repeat(2040) }],
  ['badScheme', { url: 'ftp://example.com/a' }],
  ['notUrl', { url: 'not-a-url' }],
  ['badMethod', { url: 'https://example.com', method: 'POST' }],
  ['timeoutLow', { url: 'https://example.com', timeoutMs: 500 }],
  ['timeoutHigh', { url: 'https://example.com', timeoutMs: 40000 }],
  ['timeoutFloat', { url: 'https://example.com', timeoutMs: 1500.5 }],
  ['statusLow', { url: 'https://example.com', expectStatus: 99 }],
  ['statusHigh', { url: 'https://example.com', expectStatus: 600 }],
  ['emptyText', { url: 'https://example.com', expectText: '' }],
  ['longText', { url: 'https://example.com', expectText: 'x'.repeat(257) }],
  ['headWithText', { url: 'https://example.com', method: 'HEAD', expectText: 'ok' }],
  ['degradedNeg', { url: 'https://example.com', degradedLatencyMs: -1 }],
  ['degradedHigh', { url: 'https://example.com', degradedLatencyMs: 30001 }],
  ['validMinimal', { url: 'https://example.com/health', extra: 'ignored' }],
  [
    'validFull',
    {
      url: 'https://example.com/health',
      method: 'GET',
      timeoutMs: 5000,
      expectStatus: 204,
      expectText: 'ok',
      degradedLatencyMs: 500,
    },
  ],
]
out.core.validate = Object.fromEntries(specCases.map(([k, v]) => [k, validateProbeSpec(v)]))

const normBase = validateProbeSpec({ url: 'https://example.com' }).spec
const normExpectStatus = validateProbeSpec({ url: 'https://example.com', expectStatus: 201 }).spec
const normExpectText = validateProbeSpec({ url: 'https://example.com', expectText: 'ok' }).spec
const normSlow = validateProbeSpec({ url: 'https://example.com', degradedLatencyMs: 100 }).spec

const stripUndef = (o) => JSON.parse(JSON.stringify(o))
out.core.derive = {
  failure: stripUndef(deriveProbeStatus({ failure: 'ECONNREFUSED' }, normBase)),
  noStatus: stripUndef(deriveProbeStatus({}, normBase)),
  ok200: stripUndef(deriveProbeStatus({ httpStatus: 200, latencyMs: 50 }, normBase)),
  redirect302: stripUndef(deriveProbeStatus({ httpStatus: 302, latencyMs: 50 }, normBase)),
  err503: stripUndef(deriveProbeStatus({ httpStatus: 503, latencyMs: 50 }, normBase)),
  expectStatusMatch: stripUndef(
    deriveProbeStatus({ httpStatus: 201, latencyMs: 50 }, normExpectStatus),
  ),
  expectStatusMiss: stripUndef(
    deriveProbeStatus({ httpStatus: 200, latencyMs: 50 }, normExpectStatus),
  ),
  expectTextMissing200: stripUndef(
    deriveProbeStatus({ httpStatus: 200, expectTextMatched: false, latencyMs: 50 }, normExpectText),
  ),
  expectTextMissing500: stripUndef(
    deriveProbeStatus({ httpStatus: 500, expectTextMatched: false, latencyMs: 50 }, normExpectText),
  ),
  slow200: stripUndef(deriveProbeStatus({ httpStatus: 200, latencyMs: 250 }, normSlow)),
  slow500: stripUndef(deriveProbeStatus({ httpStatus: 500, latencyMs: 250 }, normSlow)),
}

// --- PART 2: Fetch bond (@molecule/api-uptime-fetch) ---
const server = http.createServer((req, res) => {
  if (req.url === '/ok') {
    res.writeHead(200, {
      'content-type': 'application/json',
      server: 'test-srv',
      'x-secret': 'hide',
    })
    res.end(req.method === 'HEAD' ? '' : '{"status":"ok"}')
  } else if (req.url === '/r1') {
    res.writeHead(301, { location: '/r2' })
    res.end()
  } else if (req.url === '/r2') {
    res.writeHead(302, { location: '/ok' })
    res.end()
  } else if (req.url === '/see-other') {
    res.writeHead(303, { location: '/ok' })
    res.end()
  } else if (req.url === '/loop') {
    res.writeHead(302, { location: '/loop' })
    res.end()
  } else if (req.url === '/bad-scheme') {
    res.writeHead(302, { location: 'ftp://example.com/file' })
    res.end()
  } else if (req.url === '/huge') {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('A'.repeat(1_200_000))
  } else if (req.url === '/err') {
    res.writeHead(503, { 'content-type': 'text/plain' })
    res.end('down')
  } else {
    res.writeHead(404)
    res.end('not found')
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
const base = `http://127.0.0.1:${port}`

const fetchPrivate = createFetchProvider({ allowPrivateTargets: true })
const fetchPublic = createFetchProvider({ resolve: async () => null })

const sanitizeProbe = (r) => {
  const copy = { ...r }
  delete copy.checkedAt
  if (copy.latencyMs !== undefined) copy.latencyMs = copy.latencyMs >= 0 ? 'nonneg' : 'neg'
  if (copy.url) copy.url = copy.url.replace(base, 'BASE')
  if (copy.finalUrl) copy.finalUrl = copy.finalUrl.replace(base, 'BASE')
  return copy
}

out.fetch = {
  invalidSpec: await catchAsync(() => fetchPrivate.probe({ url: 'ftp://nope' })),
  privateRefused: sanitizeProbe(await fetchPublic.probe({ url: 'http://127.0.0.1/ok' })),
  okTextMatch: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/ok`, expectText: '"ok"' })),
  okTextMiss: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/ok`, expectText: 'missing' })),
  headOk: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/ok`, method: 'HEAD' })),
  redirects2: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/r1` })),
  redirect303HeadToGet: sanitizeProbe(
    await fetchPrivate.probe({ url: `${base}/see-other`, method: 'HEAD' }),
  ),
  redirectLoop: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/loop` })),
  redirectNonHttp: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/bad-scheme` })),
  hugeBodyCap: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/huge` })),
  status503: sanitizeProbe(await fetchPrivate.probe({ url: `${base}/err` })),
  expectStatus404: sanitizeProbe(
    await fetchPrivate.probe({ url: `${base}/missing`, expectStatus: 404 }),
  ),
}
await new Promise((r) => server.close(r))

// --- PART 3: Hosted bond (@molecule/api-uptime-molecule) ---
out.molecule.monitorLimits = MONITOR_LIMITS
out.molecule.secrets = uptimeMoleculeSecretDefinitions

const mockResponses = []
const capturedRequests = []
const origFetch = globalThis.fetch
globalThis.fetch = async (url, opts) => {
  capturedRequests.push({
    url: String(url),
    method: opts.method,
    auth: opts.headers.authorization,
    body: opts.body,
  })
  const next = mockResponses.shift()
  return {
    ok: next.status >= 200 && next.status < 300,
    status: next.status,
    text: async () => next.body,
  }
}

const hosted = createMoleculeProvider({
  apiKey: 'mk_test_123',
  servicesUrl: 'https://services.test/v1/',
})
const noKey = createMoleculeProvider({ apiKey: '', servicesUrl: 'https://services.test/v1' })

mockResponses.push(
  {
    status: 200,
    body: JSON.stringify({
      status: 'operational',
      checkedAt: '2026-01-01T00:00:00.000Z',
      url: 'https://example.com',
      httpStatus: 200,
      latencyMs: 42,
    }),
  },
  { status: 200, body: JSON.stringify({ bad: true }) },
  {
    status: 200,
    body: JSON.stringify({
      monitor: {
        id: 'mon_1',
        url: 'https://example.com',
        intervalSeconds: 300,
        alerting: false,
        paused: false,
      },
    }),
  },
  { status: 200, body: JSON.stringify({}) },
  { status: 200, body: JSON.stringify({ monitors: [{ id: 'mon_1' }] }) },
  {
    status: 200,
    body: JSON.stringify({
      monitor: { id: 'mon_1' },
      checks: [],
      summary: { total: 0, operational: 0, degraded: 0, down: 0, uptimePercent: null },
    }),
  },
  { status: 200, body: JSON.stringify({ removed: true, id: 'mon_1' }) },
  { status: 401, body: JSON.stringify({ error: 'bad token', errorKey: 'auth.bad' }) },
  { status: 402, body: JSON.stringify({ error: 'quota', errorKey: 'billing.quota' }) },
  { status: 404, body: JSON.stringify({ error: 'missing', errorKey: 'uptime.notFound' }) },
  { status: 413, body: JSON.stringify({ error: 'too big' }) },
  { status: 429, body: JSON.stringify({ error: 'rate' }) },
  { status: 503, body: JSON.stringify({ error: 'paused' }) },
  { status: 502, body: '<html>bad gateway</html>' },
)

out.molecule.cases = {
  noKey: await catchAsync(() => noKey.probe({ url: 'https://example.com' })),
  invalidSpecLocal: await catchAsync(() => hosted.probe({ url: 'ftp://bad' })),
  probeOk: await catchAsync(() => hosted.probe({ url: 'https://example.com', expectText: 'hi' })),
  probeBadVerdict: await catchAsync(() => hosted.probe({ url: 'https://example.com' })),
  schedBadInterval: await catchAsync(() =>
    hosted.scheduleMonitor({ url: 'https://example.com', intervalSeconds: 10 }),
  ),
  schedOk: await catchAsync(() =>
    hosted.scheduleMonitor({
      id: 'mon_1',
      url: 'https://example.com',
      intervalSeconds: 300,
      alertPush: null,
      paused: false,
    }),
  ),
  schedNoMonitor: await catchAsync(() =>
    hosted.scheduleMonitor({ url: 'https://example.com', intervalSeconds: 300 }),
  ),
  listOk: await catchAsync(() => hosted.listMonitors()),
  histEmptyId: await catchAsync(() => hosted.monitorHistory('')),
  histBadLimit: await catchAsync(() => hosted.monitorHistory('mon_1', 501)),
  histOk: await catchAsync(() => hosted.monitorHistory('mon_1', 50)),
  removeEmptyId: await catchAsync(() => hosted.removeMonitor('')),
  removeOk: await catchAsync(() => hosted.removeMonitor('mon_1')),
  err401: await catchAsync(() => hosted.listMonitors()),
  err402: await catchAsync(() => hosted.listMonitors()),
  err404: await catchAsync(() => hosted.removeMonitor('gone')),
  err413: await catchAsync(() => hosted.probe({ url: 'https://example.com' })),
  err429: await catchAsync(() => hosted.listMonitors()),
  err503: await catchAsync(() => hosted.listMonitors()),
  errNonJson: await catchAsync(() => hosted.listMonitors()),
}
out.molecule.requests = capturedRequests
globalThis.fetch = origFetch

reset()
process.stdout.write(JSON.stringify(out))
