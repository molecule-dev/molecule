import http from 'node:http'
import zlib from 'node:zlib'
import assert from 'node:assert/strict'
import {
  createProvider as createMixpanel,
  analyticsMixpanelSecretDefinitions,
} from '@molecule/api-analytics-mixpanel'
import {
  createProvider as createPostHog,
  analyticsPosthogSecretDefinitions,
} from '@molecule/api-analytics-posthog'

const warnings = []
const origWarn = console.warn
console.warn = (...args) => warnings.push(args.map(String).join(' '))

let mixpanelReply = '1'
const received = []
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    let raw = Buffer.concat(chunks)
    if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw)
    received.push({
      method: req.method,
      url: req.url,
      body: raw.toString('utf8'),
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(mixpanelReply)
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

try {
  // Missing credentials: warn once and no-op (zero requests, no throw)
  delete process.env.MIXPANEL_TOKEN
  delete process.env.POSTHOG_API_KEY
  const disabledMp = createMixpanel({ token: '' })
  await disabledMp.track({ name: 'no' })
  await disabledMp.identify({ userId: 'u' })
  await disabledMp.page({ name: 'p' })
  await disabledMp.group('g')
  await disabledMp.flush()
  const mpMissingWarn = warnings.shift()

  const disabledPh = createPostHog({ apiKey: '', host: `http://127.0.0.1:${port}` })
  await disabledPh.track({ name: 'no' })
  await disabledPh.identify({ userId: 'u' })
  await disabledPh.page({ name: 'p' })
  await disabledPh.group('g')
  await disabledPh.flush()
  const phMissingWarn = warnings.shift()
  assert.equal(received.length, 0)

  // Real unmocked Mixpanel wire delivery over loopback HTTP
  const mp = createMixpanel({
    token: 'fixture',
    host: `127.0.0.1:${port}`,
    protocol: 'http',
    groupType: 'team',
  })
  await mp.identify({
    userId: 'abc',
    name: 'Alice',
    email: 'a@example.invalid',
    traits: { tier: 1 },
  })
  await mp.track({
    name: 'test',
    timestamp: new Date(1234567890123),
    anonymousId: 'anon',
    properties: { x: true },
  })
  await mp.track({
    name: 'test2',
    userId: 'abc',
    anonymousId: 'ignore',
    properties: { x: false },
  })
  await mp.track({ name: 'empty' })
  await mp.page({
    name: 'home',
    category: 'test',
    url: 'https://example.invalid/',
    path: '/',
    referrer: 'source',
    anonymousId: 'anon',
    properties: { page_name: 'custom' },
  })
  await mp.group('org', { plan: 'free' })
  await mp.group('none')
  await mp.flush()

  const mixpanelWire = received.splice(0).map((req) => {
    const parsedUrl = new URL(req.url, `http://127.0.0.1:${port}`)
    const data = JSON.parse(
      Buffer.from(parsedUrl.searchParams.get('data'), 'base64').toString('utf8'),
    )
    if (data.properties) {
      delete data.properties.mp_lib
      delete data.properties.$lib_version
    }
    return { path: parsedUrl.pathname, data }
  })

  // Mixpanel HTTP 200 error body handling ("0" and { status: 0, error })
  const captureErr = async (fn) => {
    try {
      await fn()
      return null
    } catch (e) {
      return e.message
    }
  }
  mixpanelReply = '0'
  const mpErrZero = await captureErr(() => mp.track({ name: 'fail0' }))
  mixpanelReply = JSON.stringify({ status: 0, error: 'bad token' })
  const mpErrJson = await captureErr(() => mp.track({ name: 'failJson' }))
  mixpanelReply = '1'
  received.length = 0

  // Real unmocked PostHog wire delivery over loopback HTTP (/batch/)
  const ph = createPostHog({
    apiKey: 'fixture',
    host: `http://127.0.0.1:${port}`,
    groupType: 'team',
    flushAt: 20,
    flushInterval: 10000,
  })
  await ph.identify({
    userId: 'abc',
    name: 'Alice',
    email: 'a@example.invalid',
    traits: { tier: 1 },
  })
  await ph.track({
    name: 'test',
    timestamp: new Date(1234567890123),
    anonymousId: 'anon',
    properties: { x: true },
  })
  await ph.track({
    name: 'test2',
    userId: 'abc',
    anonymousId: 'ignore',
    properties: { x: false },
  })
  await ph.track({ name: 'empty' })
  await ph.page({
    name: 'home',
    category: 'test',
    url: 'https://example.invalid/',
    path: '/',
    referrer: 'source',
    anonymousId: 'anon',
    properties: { page_name: 'custom' },
  })
  await ph.group('org', { plan: 'free' })
  await ph.group('none')
  await ph.reset()
  // Nothing sent yet while queue < flushAt (20)
  const phRequestsBeforeFlush = received.length
  await ph.flush()

  const phReq = received.splice(0)
  assert.equal(phReq.length, 1)
  const phBody = JSON.parse(phReq[0].body)
  const posthogBatch = phBody.batch.map((ev) => {
    const props = { ...(ev.properties ?? {}) }
    for (const sdkKey of ['$lib', '$lib_version', '$is_server', '$geoip_disable', '$set_once']) {
      delete props[sdkKey]
    }
    return {
      event: ev.event,
      distinct_id: ev.distinct_id,
      properties: props,
      hasExplicitTimestamp: ev.event === 'test' ? ev.timestamp : undefined,
    }
  })

  // PostHog flushAt threshold auto-flush
  const phAuto = createPostHog({
    apiKey: 'fixture',
    host: `http://127.0.0.1:${port}`,
    flushAt: 2,
    flushInterval: 60000,
  })
  await phAuto.track({ name: 'b1', userId: 'u1' })
  await phAuto.track({ name: 'b2', userId: 'u2' })
  // Allow posthog-node's async auto-flush promise to settle
  await phAuto.flush()
  const phAutoEvents = received
    .splice(0)
    .flatMap((r) => JSON.parse(r.body).batch.map((e) => e.event))

  console.log(
    JSON.stringify({
      mpMissingWarn,
      phMissingWarn,
      mixpanelWire,
      mpErrZero,
      mpErrJson,
      posthogPath: phReq[0].url,
      posthogApiKey: phBody.api_key,
      phRequestsBeforeFlush,
      posthogBatch,
      phAutoEvents,
      secrets: {
        mixpanel: analyticsMixpanelSecretDefinitions,
        posthog: analyticsPosthogSecretDefinitions,
      },
    }),
  )
} finally {
  console.warn = origWarn
  server.close()
}
