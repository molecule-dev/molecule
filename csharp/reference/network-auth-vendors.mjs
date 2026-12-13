import { text as readStdin } from 'node:stream/consumers'
import https from 'node:https'
import { bond } from '@molecule/api-bond'
import * as supabaseAuth from '@molecule/api-external-auth-supabase'
import * as uptimeFetch from '@molecule/api-uptime-fetch'
import * as httpRelay from '@molecule/api-http-relay'

bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

const input = JSON.parse(await readStdin(process.stdin))
const { baseUrl, httpsBaseUrl, caPem } = input

https.globalAgent.options.ca = caPem

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      kind: err?.kind ?? undefined,
      status: err?.status ?? err?.response?.status ?? undefined,
      code: err?.code ?? undefined,
      isRelayError: httpRelay.isRelayError(err),
      isTimeout: err?.isTimeout ?? undefined,
    }
  }
}

function withEnv(vars, fn) {
  const saved = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    if (v === undefined || v === null) delete process.env[k]
    else process.env[k] = v
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  try {
    const res = fn()
    if (res && typeof res.then === 'function') return res.finally(restore)
    restore()
    return res
  } catch (err) {
    restore()
    throw err
  }
}

// =========================================================================
// 1. @molecule/api-external-auth-supabase
// =========================================================================
const cleanSupaEnv = {
  SUPABASE_URL: undefined,
  VITE_SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
  VITE_SUPABASE_ANON_KEY: undefined,
  VITE_SUPABASE_PUBLISHABLE_KEY: undefined,
  SUPABASE_SERVICE_ROLE_KEY: undefined,
}

supabaseAuth.resetSupabase()

const supaEmptyToken = await withEnv(cleanSupaEnv, () =>
  capture(() => supabaseAuth.provider.verifyUserToken('')),
)
const supaUnconfigured = await withEnv(cleanSupaEnv, () =>
  capture(() => supabaseAuth.provider.verifyUserToken('some-jwt')),
)
const supaHasServiceFalse = withEnv(cleanSupaEnv, () => supabaseAuth.hasServiceRole())
const supaNoServiceErr = await withEnv(
  { ...cleanSupaEnv, SUPABASE_URL: `${baseUrl}/supabase`, SUPABASE_ANON_KEY: 'anon-1' },
  () => capture(() => supabaseAuth.getServiceClient()),
)
const supaServiceNoUrlErr = await withEnv(
  { ...cleanSupaEnv, SUPABASE_SERVICE_ROLE_KEY: 'svc-1' },
  () => capture(() => supabaseAuth.getServiceClient()),
)
const supaHasServiceTrue = withEnv({ ...cleanSupaEnv, SUPABASE_SERVICE_ROLE_KEY: 'svc-1' }, () =>
  supabaseAuth.hasServiceRole(),
)

// Env fallback via VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY
supabaseAuth.resetSupabase()
const supaViteVerify = await withEnv(
  {
    ...cleanSupaEnv,
    VITE_SUPABASE_URL: `${baseUrl}/supabase`,
    VITE_SUPABASE_PUBLISHABLE_KEY: 'pub-vite-key',
  },
  () => capture(() => supabaseAuth.provider.verifyUserToken('valid-user-jwt')),
)

// Explicit configureSupabase wins over env & supports merging + cache invalidation
supabaseAuth.resetSupabase()
supabaseAuth.configureSupabase({ url: `${baseUrl}/supabase` })
supabaseAuth.configureSupabase({ anonKey: 'cfg-anon-key' })
const supaVerifyOk = await withEnv(
  { ...cleanSupaEnv, SUPABASE_URL: 'http://ignored.invalid', SUPABASE_ANON_KEY: 'ignored' },
  () => capture(() => supabaseAuth.provider.verifyUserToken('valid-user-jwt')),
)
const supaVerifyNoEmail = await capture(() => supabaseAuth.provider.verifyUserToken('no-email-jwt'))
const supaVerifyNoId = await capture(() => supabaseAuth.provider.verifyUserToken('no-id-jwt'))
const supaVerifyInvalid = await capture(() => supabaseAuth.provider.verifyUserToken('expired-jwt'))

supabaseAuth.resetSupabase()
const supaAfterReset = await withEnv(cleanSupaEnv, () =>
  capture(() => supabaseAuth.provider.verifyUserToken('after-reset')),
)

const supabaseResult = {
  supaEmptyToken,
  supaUnconfigured,
  supaHasServiceFalse,
  supaNoServiceErr,
  supaServiceNoUrlErr,
  supaHasServiceTrue,
  supaViteVerify,
  supaVerifyOk,
  supaVerifyNoEmail,
  supaVerifyNoId,
  supaVerifyInvalid,
  supaAfterReset,
}

// =========================================================================
// 2. @molecule/api-uptime-fetch
// =========================================================================
const strictUptime = uptimeFetch.createProvider()
const localUptime = uptimeFetch.createProvider({
  allowPrivateTargets: true,
  resolve: async (hostname) =>
    hostname === 'localhost' || hostname === '127.0.0.1'
      ? { address: '127.0.0.1', family: 4 }
      : null,
})

const upBadUrl = await capture(() => localUptime.probe({ url: 'ftp://example.com' }))
const upHeadExpect = await capture(() =>
  localUptime.probe({ url: 'https://example.com', method: 'HEAD', expectText: 'ok' }),
)
const upRefusedPrivate = await strictUptime.probe({ url: `${baseUrl}/up/ok` })

const upRedirectToMeta = await uptimeFetch
  .createProvider({
    resolve: async (hostname) =>
      hostname === new URL(baseUrl).hostname ? { address: '127.0.0.1', family: 4 } : null,
  })
  .probe({ url: `${baseUrl}/up/redir-meta` })

const upOk = await localUptime.probe({ url: `${baseUrl}/up/ok`, expectText: '"ok"' })
const upMissingText = await localUptime.probe({ url: `${baseUrl}/up/ok`, expectText: 'missing' })
const up503 = await localUptime.probe({ url: `${baseUrl}/up/503` })
const upHead = await localUptime.probe({ url: `${baseUrl}/up/ok`, method: 'HEAD' })
const upRedirect302 = await localUptime.probe({ url: `${baseUrl}/up/redir-ok`, expectText: '"ok"' })
const upRedirect303Head = await localUptime.probe({
  url: `${baseUrl}/up/redir-303`,
  method: 'HEAD',
})
const upRedirectLoop = await localUptime.probe({ url: `${baseUrl}/up/redir-loop` })
const upRedirectFtp = await localUptime.probe({ url: `${baseUrl}/up/redir-ftp` })
const upSlow = await localUptime.probe({ url: `${baseUrl}/up/slow`, degradedLatencyMs: 10 })
const upConnRefused = await localUptime.probe({ url: 'http://127.0.0.1:1/' })
const upHugeBody = await localUptime.probe({ url: `${baseUrl}/up/huge`, expectText: 'needle' })
const upHttpsTls = await localUptime.probe({ url: `${httpsBaseUrl}/up/tls`, expectText: 'secure' })

const uptimeResult = {
  upBadUrl,
  upHeadExpect,
  upRefusedPrivate,
  upRedirectToMeta,
  upOk,
  upMissingText,
  up503,
  upHead,
  upRedirect302,
  upRedirect303Head,
  upRedirectLoop,
  upRedirectFtp,
  upSlow,
  upConnRefused,
  upHugeBody,
  upHttpsTls,
}

// =========================================================================
// 3. @molecule/api-http-relay
// =========================================================================
const relayUtils = {
  status200: httpRelay.statusTextFor(200),
  status413: httpRelay.statusTextFor(413),
  status422: httpRelay.statusTextFor(422),
  status418: httpRelay.statusTextFor(418),
  authPair: httpRelay.authorizationFor('proj-1:secret-mac'),
  authAlreadyEncoded: httpRelay.authorizationFor('cHJvai0xOnNlY3JldA=='),
  authWithBasic: httpRelay.authorizationFor('Basic proj-1:secret-mac'),
  isEndpointSame: httpRelay.isRelayEndpoint(
    new URL('https://api.molecule.dev/api/egress-relay/?x=1'),
    new URL('https://api.molecule.dev/api/egress-relay'),
  ),
  isEndpointDiff: httpRelay.isRelayEndpoint(
    new URL('https://api.molecule.dev/api/other'),
    new URL('https://api.molecule.dev/api/egress-relay'),
  ),
}

const cleanRelayEnv = {
  MOLECULE_EGRESS_RELAY_URL: undefined,
  MOLECULE_EGRESS_CREDENTIAL: undefined,
}

const relayNoUrl = await withEnv(cleanRelayEnv, () =>
  capture(() => httpRelay.createRelayClient().get('https://upstream.test/a')),
)
const relayNoCred = await withEnv(cleanRelayEnv, () =>
  capture(() =>
    httpRelay.createRelayClient({ relayUrl: `${baseUrl}/relay` }).get('https://upstream.test/a'),
  ),
)
const relayBadUrl = await withEnv(cleanRelayEnv, () =>
  capture(() =>
    httpRelay
      .createRelayClient({ relayUrl: 'not-a-url', credential: 'p:m' })
      .get('https://upstream.test/a'),
  ),
)

const relayClient = httpRelay.createRelayClient({
  relayUrl: `${baseUrl}/relay`,
  credential: 'proj-1:mac-secret',
  maxRedirects: 2,
  bypass: (u) => u.pathname.startsWith('/bypass-me'),
})

const relayGetJson = await capture(() =>
  relayClient.get('/items', {
    baseURL: 'https://api.example.com',
    params: { q: 'hello world', page: 2 },
    headers: { 'X-Custom': 'val' },
  }),
)
const relayPostJson = await capture(() =>
  relayClient.post(
    'https://api.example.com/items',
    { name: 'Widget' },
    { headers: { Authorization: 'Bearer up-tok' } },
  ),
)
const relayGetText = await capture(() =>
  relayClient.get('https://api.example.com/plain', { responseType: 'text' }),
)
const relayNonJsonAsJson = await capture(() => relayClient.get('https://api.example.com/plain'))
const relayUpstream404 = await capture(() => relayClient.get('https://api.example.com/missing'))
const relayRefused403 = await capture(() => relayClient.get('https://blocked.example.com/secret'))
const relayUnavailable502 = await capture(() => relayClient.get('https://relay-down.example.com/x'))
const relayProtocolErr = await capture(() => relayClient.get('https://relay-proto.example.com/x'))
const relayRedirect302Cross = await capture(() =>
  relayClient.post(
    'https://api.example.com/redir-302-cross',
    { secret: 'drop-me' },
    { headers: { Authorization: 'Bearer drop-me', Cookie: 'sid=1', 'X-Keep': 'yes' } },
  ),
)
const relayRedirect307Same = await capture(() =>
  relayClient.post(
    'https://api.example.com/redir-307-same',
    { keep: true },
    { headers: { Authorization: 'Bearer keep-me' } },
  ),
)
const relayRedirectManual = await capture(async () => {
  const res = await httpRelay.createRelayFetch({
    relayUrl: `${baseUrl}/relay`,
    credential: 'proj-1:mac-secret',
  })('https://api.example.com/redir-302-cross', { redirect: 'manual' })
  return {
    status: res.status,
    statusText: res.statusText,
    location: res.headers.get('location'),
    redirected: res.redirected,
  }
})
const relayRedirectError = await capture(() =>
  relayClient.get('https://api.example.com/redir-302-cross', { redirect: 'error' }),
)
const relayRedirectLoop = await capture(() => relayClient.get('https://api.example.com/redir-loop'))
const relayRedirectFtp = await capture(() => relayClient.get('https://api.example.com/redir-ftp'))
const relayBypass = await capture(() => relayClient.get(`${baseUrl}/bypass-me/direct`))
const relayTimeout = await capture(() =>
  relayClient.get('https://api.example.com/slow-relay', { timeout: 120 }),
)

const relayResult = {
  relayUtils,
  relayNoUrl,
  relayNoCred,
  relayBadUrl,
  relayGetJson,
  relayPostJson,
  relayGetText,
  relayNonJsonAsJson,
  relayUpstream404,
  relayRefused403,
  relayUnavailable502,
  relayProtocolErr,
  relayRedirect302Cross,
  relayRedirect307Same,
  relayRedirectManual,
  relayRedirectError,
  relayRedirectLoop,
  relayRedirectFtp,
  relayBypass,
  relayTimeout,
  secrets: httpRelay.httpRelaySecretDefinitions,
}

console.log(
  JSON.stringify({
    supabase: supabaseResult,
    uptime: uptimeResult,
    relay: relayResult,
  }),
)
