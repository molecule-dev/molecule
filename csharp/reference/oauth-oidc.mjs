import { text as readStdin } from 'node:stream/consumers'
import { createSign } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { bond } from '@molecule/api-bond'
import { setClient } from '@molecule/api-http'
import { resetBondFailureThrottleForTests } from '@molecule/api-analytics'

const logEntries = []
const failureEvents = []
const silent = () => {}
bond('logger', {
  debug: silent,
  info: silent,
  warn: (...args) => logEntries.push({ level: 'warn', args }),
  error: (...args) => logEntries.push({ level: 'error', args }),
})
bond('analytics', {
  track: async (event) => {
    failureEvents.push(event)
  },
})

const apple = await import('@molecule/api-oauth-apple')
const microsoft = await import('@molecule/api-oauth-microsoft')

const input = JSON.parse(await readStdin(process.stdin))
const {
  ecPrivatePem,
  ecPublicPem,
  csharpClientSecret,
  csharpEscapedClientSecret,
  rsaAPrivatePem,
  rsaAJwk,
  rsaBPrivatePem,
  rsaBJwk,
  nowSec,
} = input

const REASONS = {
  200: 'OK',
  302: 'Found',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
}

function resetObs() {
  resetBondFailureThrottleForTests()
  logEntries.length = 0
  failureEvents.length = 0
}

function makeResponse(step) {
  if (step.throwMessage) {
    const err = new Error(step.throwMessage)
    if (step.status) err.response = { status: step.status, data: step.body ?? null }
    throw err
  }
  const status = step.status ?? 200
  if ([301, 302, 303, 307, 308].includes(status)) {
    throw new Error('fetch failed')
  }
  const data = step.rawText !== undefined ? null : (step.body ?? null)
  if (status >= 400) {
    const err = new Error(`HTTP ${status}: ${REASONS[status] ?? ''}`)
    err.response = { status, statusText: REASONS[status] ?? '', data }
    throw err
  }
  return { status, data }
}

const base64Url = (raw) =>
  Buffer.from(raw).toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_')

const signRs256Raw = (privatePem, headerObj, payloadObj, overrideSig) => {
  const h = base64Url(JSON.stringify(headerObj))
  const p = base64Url(JSON.stringify(payloadObj))
  const signingInput = `${h}.${p}`
  if (overrideSig !== undefined) return `${signingInput}.${overrideSig}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  return `${signingInput}.${base64Url(signer.sign(privatePem))}`
}

// ============================================================================
// APPLE
// ============================================================================
const APPLE_CLIENT_ID = 'com.example.app'
const APPLE_TEAM_ID = 'TEAM123456'
const APPLE_KEY_ID = 'KEY1234567'
const APPLE_KID = 'AIDOPK1'
const realNowSec = Math.floor(Date.now() / 1000)

const appleJwkA = {
  kty: 'RSA',
  kid: APPLE_KID,
  use: 'sig',
  alg: 'RS256',
  n: rsaAJwk.n,
  e: rsaAJwk.e,
}
const appleJwkOld = {
  kty: 'RSA',
  kid: 'OLD-KID',
  use: 'sig',
  alg: 'RS256',
  n: rsaBJwk.n,
  e: rsaBJwk.e,
}

function signAppleToken(overrides = {}, headerOverrides = {}, privPem = rsaAPrivatePem) {
  const payload = {
    iss: 'https://appleid.apple.com',
    aud: APPLE_CLIENT_ID,
    sub: '001234.apple.user',
    iat: realNowSec - 60,
    exp: realNowSec + 600,
    email: 'tester@privaterelay.appleid.com',
    email_verified: 'true',
    ...overrides,
  }
  for (const [k, v] of Object.entries(payload)) {
    if (v === '__DELETE__') delete payload[k]
  }
  const header = { alg: 'RS256', kid: APPLE_KID, typ: 'JWT', ...headerOverrides }
  for (const [k, v] of Object.entries(header)) {
    if (v === '__DELETE__') delete header[k]
  }
  return signRs256Raw(privPem, header, payload)
}

function setAppleEnv(env) {
  for (const k of [
    'OAUTH_APPLE_CLIENT_ID',
    'OAUTH_APPLE_TEAM_ID',
    'OAUTH_APPLE_KEY_ID',
    'OAUTH_APPLE_PRIVATE_KEY',
    'APP_ORIGIN',
  ]) {
    delete process.env[k]
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== null && v !== undefined) process.env[k] = v
  }
}

const appleConstants = {
  serverName: apple.serverName,
  APPLE_AUTHORIZATION_URL: apple.APPLE_AUTHORIZATION_URL,
  DEFAULT_APPLE_SCOPE: apple.DEFAULT_APPLE_SCOPE,
  APPLE_TOKEN_URL: apple.APPLE_TOKEN_URL,
  APPLE_JWKS_URL: apple.APPLE_JWKS_URL,
  APPLE_ID_TOKEN_ISSUER: apple.APPLE_ID_TOKEN_ISSUER,
  APPLE_CLIENT_SECRET_DEFAULT_LIFETIME_SECONDS: apple.APPLE_CLIENT_SECRET_DEFAULT_LIFETIME_SECONDS,
  APPLE_CLIENT_SECRET_MAX_LIFETIME_SECONDS: apple.APPLE_CLIENT_SECRET_MAX_LIFETIME_SECONDS,
  JWKS_CACHE_TTL_MS: apple.JWKS_CACHE_TTL_MS,
}

const appleAuthorizationUrls = []
for (const tc of [
  {
    label: 'default_form_post',
    clientId: APPLE_CLIENT_ID,
    options: { state: 'xyz+1', redirectUri: 'https://app.example.com/auth/apple/callback' },
  },
  {
    label: 'scope_without_name_email_query',
    clientId: APPLE_CLIENT_ID,
    options: { state: 's', redirectUri: 'https://app.example.com/cb', scope: 'openid' },
  },
  {
    label: 'explicit_response_mode_and_nonce',
    clientId: APPLE_CLIENT_ID,
    options: {
      state: 's',
      redirectUri: 'https://app.example.com/cb',
      responseMode: 'fragment',
      nonce: 'n-0S6_WzA2Mj',
    },
  },
  {
    label: 'missing_client_id',
    clientId: null,
    options: { state: 's', redirectUri: 'https://app.example.com/cb' },
  },
  {
    label: 'blank_state',
    clientId: APPLE_CLIENT_ID,
    options: { state: '   ', redirectUri: 'https://app.example.com/cb' },
  },
  {
    label: 'empty_redirect_uri',
    clientId: APPLE_CLIENT_ID,
    options: { state: 's', redirectUri: '' },
  },
]) {
  setAppleEnv(tc.clientId ? { OAUTH_APPLE_CLIENT_ID: tc.clientId } : {})
  let outcome
  try {
    outcome = { url: apple.getAuthorizationUrl(tc.options) }
  } catch (error) {
    outcome = { error: error.message }
  }
  appleAuthorizationUrls.push({ ...tc, outcome })
}

// Client secret cross-verification & validation errors
const csharpVerifiedRaw = jwt.verify(csharpClientSecret, ecPublicPem, {
  algorithms: ['ES256'],
  complete: true,
})
const csharpEscapedVerifiedRaw = jwt.verify(csharpEscapedClientSecret, ecPublicPem, {
  algorithms: ['ES256'],
  complete: true,
})
const nodeClientSecret = apple.createAppleClientSecret({
  teamId: APPLE_TEAM_ID,
  clientId: APPLE_CLIENT_ID,
  keyId: APPLE_KEY_ID,
  privateKey: ecPrivatePem,
  lifetimeSeconds: 600,
})
const nodeEscapedClientSecret = apple.createAppleClientSecret({
  teamId: APPLE_TEAM_ID,
  clientId: APPLE_CLIENT_ID,
  keyId: APPLE_KEY_ID,
  privateKey: ecPrivatePem.replace(/\n/g, '\\n'),
})
const nodeMaxLifetimeToken = apple.createAppleClientSecret({
  teamId: APPLE_TEAM_ID,
  clientId: APPLE_CLIENT_ID,
  keyId: APPLE_KEY_ID,
  privateKey: ecPrivatePem,
  lifetimeSeconds: apple.APPLE_CLIENT_SECRET_MAX_LIFETIME_SECONDS,
})

const appleClientSecretErrors = []
for (const tc of [
  {
    label: 'missing_teamId',
    input: { teamId: '', clientId: APPLE_CLIENT_ID, keyId: APPLE_KEY_ID, privateKey: ecPrivatePem },
  },
  {
    label: 'missing_clientId',
    input: { teamId: APPLE_TEAM_ID, clientId: '', keyId: APPLE_KEY_ID, privateKey: ecPrivatePem },
  },
  {
    label: 'missing_keyId',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: '',
      privateKey: ecPrivatePem,
    },
  },
  {
    label: 'missing_privateKey',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: APPLE_KEY_ID,
      privateKey: '',
    },
  },
  {
    label: 'zero_lifetime',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: APPLE_KEY_ID,
      privateKey: ecPrivatePem,
      lifetimeSeconds: 0,
    },
  },
  {
    label: 'negative_lifetime',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: APPLE_KEY_ID,
      privateKey: ecPrivatePem,
      lifetimeSeconds: -1,
    },
  },
  {
    label: 'over_max_lifetime',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: APPLE_KEY_ID,
      privateKey: ecPrivatePem,
      lifetimeSeconds: apple.APPLE_CLIENT_SECRET_MAX_LIFETIME_SECONDS + 1,
    },
  },
  {
    label: 'fractional_lifetime',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: APPLE_KEY_ID,
      privateKey: ecPrivatePem,
      lifetimeSeconds: 0.5,
    },
  },
  {
    label: 'nan_lifetime',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: APPLE_KEY_ID,
      privateKey: ecPrivatePem,
      lifetimeSeconds: Number.NaN,
    },
  },
  {
    label: 'malformed_pem',
    input: {
      teamId: APPLE_TEAM_ID,
      clientId: APPLE_CLIENT_ID,
      keyId: APPLE_KEY_ID,
      privateKey: 'NOT-A-REAL-PEM-SECRET',
    },
  },
]) {
  let error = null
  try {
    apple.createAppleClientSecret(tc.input)
  } catch (e) {
    error = e.message
  }
  appleClientSecretErrors.push({ label: tc.label, error })
}

// jwkToPem
const validPem = apple.jwkToPem(appleJwkA)
let invalidJwkError = null
try {
  apple.jwkToPem({ kty: 'NOT-A-KEY-TYPE', kid: 'x', n: '', e: '' })
} catch (e) {
  invalidJwkError = e.message
}

// JWKS cache behavior
const appleJwksChecks = {}
{
  resetObs()
  apple.resetJwksCache()
  let calls = 0
  setClient({
    get: async () => {
      calls++
      return {
        data: {
          keys: [appleJwkA, { ...appleJwkOld, kid: '' }, appleJwkOld],
        },
      }
    },
  })
  const first = await apple.getAppleJwks()
  await apple.getAppleJwks()
  appleJwksChecks.initialKeys = [...first.keys()]
  appleJwksChecks.cachedCalls = calls

  apple.resetJwksCache()
  await apple.getAppleJwks()
  appleJwksChecks.afterResetCalls = calls

  // Empty keys response
  resetObs()
  apple.resetJwksCache()
  setClient({ get: async () => ({ data: { keys: [] } }) })
  const emptyMap = await apple.getAppleJwks()
  appleJwksChecks.emptySize = emptyMap.size
  appleJwksChecks.emptyFailures = failureEvents.map((e) => ({
    name: e.name,
    properties: e.properties,
  }))

  // Concurrent failure dedup
  resetObs()
  apple.resetJwksCache()
  let failReq
  let failCalls = 0
  setClient({
    get: () => {
      failCalls++
      return new Promise((_res, rej) => {
        failReq = rej
      })
    },
  })
  const p = Promise.allSettled([apple.getAppleJwks(), apple.getAppleJwks()])
  failReq(new Error('private upstream error'))
  const settled = await p
  appleJwksChecks.concurrentFailCalls = failCalls
  appleJwksChecks.concurrentSameInstance = settled[0].reason === settled[1].reason
  appleJwksChecks.concurrentMessage = settled[0].reason.message
  appleJwksChecks.concurrentFailures = failureEvents.map((e) => ({
    name: e.name,
    properties: e.properties,
  }))
}

// Apple verifyIdToken & getUserInfo cases
const appleIdTokenCases = []
const validAppleIdToken = signAppleToken()
const hs256ForgedApple = jwt.sign(
  {
    iss: 'https://appleid.apple.com',
    aud: APPLE_CLIENT_ID,
    sub: '001234.apple.user',
    iat: realNowSec - 60,
    exp: realNowSec + 600,
  },
  'attacker-secret',
  { algorithm: 'HS256', keyid: APPLE_KID },
)

for (const tc of [
  {
    label: 'valid_token',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: validAppleIdToken,
    viaGetUserInfo: true,
  },
  {
    label: 'rotation_refresh_succeeds',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [
      { status: 200, body: { keys: [appleJwkOld] } },
      { status: 200, body: { keys: [appleJwkA] } },
    ],
    token: validAppleIdToken,
  },
  {
    label: 'rotation_still_missing_kid',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [
      { status: 200, body: { keys: [appleJwkOld] } },
      { status: 200, body: { keys: [appleJwkOld] } },
    ],
    token: validAppleIdToken,
  },
  {
    label: 'empty_token',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [],
    token: '',
  },
  {
    label: 'missing_client_id',
    clientId: null,
    jwksSteps: [],
    token: validAppleIdToken,
  },
  {
    label: 'undecodable_token',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [],
    token: 'not.a.jwt.really',
  },
  {
    label: 'missing_kid',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [],
    token: signAppleToken({}, { kid: '__DELETE__' }),
  },
  {
    label: 'hs256_alg_confusion',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [],
    token: hs256ForgedApple,
  },
  {
    label: 'jwk_use_enc',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [{ ...appleJwkA, use: 'enc' }] } }],
    token: validAppleIdToken,
  },
  {
    label: 'jwk_alg_rs384',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [{ ...appleJwkA, alg: 'RS384' }] } }],
    token: validAppleIdToken,
  },
  {
    label: 'jwk_kty_ec',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [{ ...appleJwkA, kty: 'EC' }] } }],
    token: validAppleIdToken,
  },
  {
    label: 'bad_signature',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({}, {}, rsaBPrivatePem),
  },
  {
    label: 'wrong_issuer',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({ iss: 'https://evil.example.com' }),
  },
  {
    label: 'wrong_audience',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({ aud: 'someone.else' }),
  },
  {
    label: 'expired_token',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({ iat: realNowSec - 3600, exp: realNowSec - 60 }),
  },
  {
    label: 'missing_exp',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({ exp: '__DELETE__' }),
  },
  {
    label: 'missing_iat',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({ iat: '__DELETE__' }),
  },
  {
    label: 'numeric_sub',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({ sub: 123 }),
  },
  {
    label: 'blank_sub',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [appleJwkA] } }],
    token: signAppleToken({ sub: '   ' }),
  },
  {
    label: 'jwks_http_500',
    clientId: APPLE_CLIENT_ID,
    jwksSteps: [{ status: 500, rawText: 'Down' }],
    token: validAppleIdToken,
  },
]) {
  resetObs()
  apple.resetJwksCache()
  setAppleEnv(tc.clientId ? { OAUTH_APPLE_CLIENT_ID: tc.clientId } : {})
  let httpCalls = 0
  setClient({
    get: async () => {
      const step = tc.jwksSteps[Math.min(httpCalls, tc.jwksSteps.length - 1)]
      httpCalls++
      return makeResponse(step)
    },
  })
  let outcome
  try {
    const claims = tc.viaGetUserInfo
      ? await apple.getUserInfo(tc.token)
      : await apple.verifyIdToken(tc.token)
    outcome = { claims }
  } catch (error) {
    outcome = { error: error.message }
  }
  appleIdTokenCases.push({
    ...tc,
    outcome,
    httpCalls,
    failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
  })
}

// Apple exchangeCodeForTokens & refreshAccessToken cases
const appleBaseEnv = {
  OAUTH_APPLE_CLIENT_ID: APPLE_CLIENT_ID,
  OAUTH_APPLE_TEAM_ID: APPLE_TEAM_ID,
  OAUTH_APPLE_KEY_ID: APPLE_KEY_ID,
  OAUTH_APPLE_PRIVATE_KEY: ecPrivatePem,
  APP_ORIGIN: 'https://origin.example',
}

const appleTokenCases = []
for (const tc of [
  {
    label: 'exchange_explicit_redirect',
    op: 'exchange',
    env: appleBaseEnv,
    arg: 'code+1',
    redirectUri: 'https://custom.example/cb',
    step: {
      status: 200,
      body: {
        access_token: 'at',
        expires_in: 3600,
        id_token: 'idt',
        refresh_token: 'rt',
        token_type: 'Bearer',
      },
    },
  },
  {
    label: 'exchange_app_origin_fallback',
    op: 'exchange',
    env: appleBaseEnv,
    arg: 'code+1',
    redirectUri: null,
    step: {
      status: 200,
      body: { access_token: 'at', expires_in: 3600, id_token: 'idt', token_type: 'Bearer' },
    },
  },
  {
    label: 'exchange_empty_redirect_fallback',
    op: 'exchange',
    env: { ...appleBaseEnv, APP_ORIGIN: null },
    arg: 'code+1',
    redirectUri: null,
    step: { status: 200, body: { access_token: 'at', id_token: 'idt' } },
  },
  {
    label: 'exchange_missing_client_id',
    op: 'exchange',
    env: { ...appleBaseEnv, OAUTH_APPLE_CLIENT_ID: null },
    arg: 'code+1',
    redirectUri: null,
    step: { status: 200, body: {} },
  },
  {
    label: 'exchange_missing_team_id',
    op: 'exchange',
    env: { ...appleBaseEnv, OAUTH_APPLE_TEAM_ID: null },
    arg: 'code+1',
    redirectUri: null,
    step: { status: 200, body: {} },
  },
  {
    label: 'exchange_missing_key_id',
    op: 'exchange',
    env: { ...appleBaseEnv, OAUTH_APPLE_KEY_ID: null },
    arg: 'code+1',
    redirectUri: null,
    step: { status: 200, body: {} },
  },
  {
    label: 'exchange_missing_private_key',
    op: 'exchange',
    env: { ...appleBaseEnv, OAUTH_APPLE_PRIVATE_KEY: null },
    arg: 'code+1',
    redirectUri: null,
    step: { status: 200, body: {} },
  },
  {
    label: 'exchange_missing_id_token',
    op: 'exchange',
    env: appleBaseEnv,
    arg: 'code+1',
    redirectUri: 'https://custom.example/cb',
    step: { status: 200, body: { access_token: 'at' } },
  },
  {
    label: 'exchange_400_invalid_grant',
    op: 'exchange',
    env: appleBaseEnv,
    arg: 'bad+code',
    redirectUri: 'https://custom.example/cb',
    step: { status: 400, body: { error: 'invalid_grant' } },
  },
  {
    label: 'exchange_400_invalid_client',
    op: 'exchange',
    env: appleBaseEnv,
    arg: 'bad+code',
    redirectUri: 'https://custom.example/cb',
    step: { status: 400, body: { error: 'invalid_client' } },
  },
  {
    label: 'refresh_happy_without_id_token',
    op: 'refresh',
    env: appleBaseEnv,
    arg: 'refresh+tok',
    redirectUri: null,
    step: { status: 200, body: { access_token: 'new-at', expires_in: 3600, token_type: 'Bearer' } },
  },
  {
    label: 'refresh_redacts_secret_and_token',
    op: 'refresh',
    env: appleBaseEnv,
    arg: 'refresh+tok',
    redirectUri: null,
    step: {
      status: 502,
      leakClientSecret: true,
      throwMessage: 'fail secret=__CLIENT_SECRET__ rt=refresh+tok ert=refresh%2Btok',
    },
  },
]) {
  resetObs()
  setAppleEnv(tc.env)
  const requests = []
  setClient({
    post: async (url, body, options) => {
      const params = Object.fromEntries(new URLSearchParams(body))
      const clientSecret = params.client_secret
      const normalizedParams = { ...params }
      if (normalizedParams.client_secret) normalizedParams.client_secret = '<JWT>'
      requests.push({
        url,
        params: normalizedParams,
        headers: Object.fromEntries(new Headers(options.headers)),
        redirect: options.redirect,
        timeout: options.timeout,
      })
      const step = tc.step.leakClientSecret
        ? {
            ...tc.step,
            throwMessage: tc.step.throwMessage.replace('__CLIENT_SECRET__', clientSecret),
          }
        : tc.step
      return makeResponse(step)
    },
  })
  let outcome
  try {
    const data =
      tc.op === 'exchange'
        ? await apple.exchangeCodeForTokens(tc.arg, tc.redirectUri ?? undefined)
        : await apple.refreshAccessToken(tc.arg)
    outcome = { result: data }
  } catch (error) {
    outcome = { error: error.message, status: error.status ?? error.response?.status ?? null }
  }
  appleTokenCases.push({
    ...tc,
    outcome,
    requests,
    failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
  })
}

// Apple verify() cases
const appleVerifyCases = []
for (const tc of [
  {
    label: 'verify_email_verified_string_true',
    code: 'auth+code',
    redirectUri: 'https://app.example/cb',
    steps: [
      {
        status: 200,
        body: {
          access_token: 'secret-at',
          expires_in: 3600,
          id_token: signAppleToken({ email_verified: 'true' }),
          refresh_token: 'secret-rt',
          token_type: 'Bearer',
        },
      },
      { status: 200, body: { keys: [appleJwkA] } },
    ],
  },
  {
    label: 'verify_email_verified_bool_true',
    code: 'auth+code',
    redirectUri: 'https://app.example/cb',
    steps: [
      {
        status: 200,
        body: { access_token: 'at', id_token: signAppleToken({ email_verified: true }) },
      },
      { status: 200, body: { keys: [appleJwkA] } },
    ],
  },
  {
    label: 'verify_email_verified_string_false',
    code: 'auth+code',
    redirectUri: null,
    steps: [
      {
        status: 200,
        body: { access_token: 'at', id_token: signAppleToken({ email_verified: 'false' }) },
      },
      { status: 200, body: { keys: [appleJwkA] } },
    ],
  },
  {
    label: 'verify_no_email_falls_back_to_sub',
    code: 'auth+code',
    redirectUri: null,
    steps: [
      {
        status: 200,
        body: {
          access_token: 'at',
          id_token: signAppleToken({ email: '__DELETE__', email_verified: '__DELETE__' }),
        },
      },
      { status: 200, body: { keys: [appleJwkA] } },
    ],
  },
  {
    label: 'verify_400_invalid_grant_returns_null',
    code: 'expired+code',
    redirectUri: null,
    steps: [{ status: 400, body: { error: 'invalid_grant' } }],
  },
  {
    label: 'verify_400_invalid_client_throws_redacted',
    code: 'attacker+code',
    redirectUri: null,
    steps: [
      {
        status: 400,
        body: { error: 'invalid_client' },
        throwMessage: 'token failed for attacker+code and attacker%2Bcode',
      },
    ],
  },
  {
    label: 'verify_500_invalid_grant_throws',
    code: 'auth+code',
    redirectUri: null,
    steps: [{ status: 500, body: { error: 'invalid_grant' } }],
  },
  {
    label: 'verify_bad_id_token_aud_throws',
    code: 'auth+code',
    redirectUri: null,
    steps: [
      { status: 200, body: { access_token: 'at', id_token: signAppleToken({ aud: 'other.app' }) } },
      { status: 200, body: { keys: [appleJwkA] } },
    ],
  },
]) {
  resetObs()
  apple.resetJwksCache()
  setAppleEnv(appleBaseEnv)
  const requests = []
  let idx = 0
  setClient({
    post: async (url, body, options) => {
      requests.push({
        method: 'POST',
        url,
        headers: Object.fromEntries(new Headers(options.headers)),
      })
      return makeResponse(tc.steps[idx++])
    },
    get: async (url, options) => {
      requests.push({
        method: 'GET',
        url,
        headers: Object.fromEntries(new Headers(options.headers)),
      })
      return makeResponse(tc.steps[idx++])
    },
  })
  let outcome
  try {
    outcome = { result: await apple.verify(tc.code, undefined, tc.redirectUri ?? undefined) }
  } catch (error) {
    outcome = { error: error.message, status: error.status ?? null }
  }
  appleVerifyCases.push({
    ...tc,
    outcome,
    requests,
    failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
    logLevels: logEntries.map((e) => e.level),
  })
}

// ============================================================================
// MICROSOFT
// ============================================================================
const MS_CLIENT_ID = 'test-ms-client-id'
const MS_CLIENT_SECRET = 'super&secret+shhh'
const MS_DIR = '11111111-2222-3333-4444-555555555555'
const MS_OTHER_DIR = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const MS_PERSONAL = '9188040d-6c67-4c5b-b112-36a304b66dad'

const msJwkA = {
  kty: 'RSA',
  kid: 'kid-A',
  n: rsaAJwk.n,
  e: rsaAJwk.e,
  alg: 'RS256',
  use: 'sig',
  issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
}
const msJwkOld = {
  kty: 'RSA',
  kid: 'kid-old',
  n: rsaBJwk.n,
  e: rsaBJwk.e,
  alg: 'RS256',
  use: 'sig',
  issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
}

function setMsEnv(env) {
  for (const k of [
    'OAUTH_MICROSOFT_CLIENT_ID',
    'OAUTH_MICROSOFT_CLIENT_SECRET',
    'OAUTH_MICROSOFT_TENANT_ID',
    'APP_ORIGIN',
  ]) {
    delete process.env[k]
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== null && v !== undefined) process.env[k] = v
  }
}

const msBaseEnv = {
  OAUTH_MICROSOFT_CLIENT_ID: MS_CLIENT_ID,
  OAUTH_MICROSOFT_CLIENT_SECRET: MS_CLIENT_SECRET,
  APP_ORIGIN: 'https://origin.example',
}

const msConstants = {
  serverName: microsoft.serverName,
  DEFAULT_SCOPE: microsoft.DEFAULT_SCOPE,
  GRAPH_ME_URL: microsoft.GRAPH_ME_URL,
}

const msResolveConfigCases = []
for (const tc of [
  { label: 'env_defaults', env: msBaseEnv, overrides: null },
  { label: 'empty_env', env: {}, overrides: null },
  {
    label: 'explicit_overrides',
    env: msBaseEnv,
    overrides: {
      tenantId: 'org-guid',
      clientId: 'override-client',
      clientSecret: 'override-secret',
      defaultScope: 'openid offline_access',
    },
  },
  {
    label: 'env_tenant',
    env: { ...msBaseEnv, OAUTH_MICROSOFT_TENANT_ID: MS_DIR },
    overrides: { tenantId: '' },
  },
]) {
  setMsEnv(tc.env)
  msResolveConfigCases.push({
    ...tc,
    result: microsoft.resolveConfig(tc.overrides ?? undefined),
  })
}

const msSanitizeErrorCases = []
for (const tc of [
  {
    label: 'raw_and_encoded',
    message: 'secret=super&secret+shhh enc=super%26secret%2Bshhh code=ab',
    status: 401,
    secrets: [MS_CLIENT_SECRET, 'ab'],
  },
  {
    label: 'marker_collision',
    message: 'code=REDACTED other=super&secret+shhh',
    status: null,
    secrets: ['REDACTED', MS_CLIENT_SECRET],
  },
  {
    label: 'plain_string',
    message: 'plain failure super&secret+shhh',
    status: null,
    secrets: [MS_CLIENT_SECRET],
    asString: true,
  },
]) {
  const inputErr = tc.asString
    ? tc.message
    : Object.assign(
        new Error(tc.message),
        tc.status ? { response: { status: tc.status, data: { echo: MS_CLIENT_SECRET } } } : {},
      )
  const safe = microsoft.sanitizeError(inputErr, tc.secrets)
  msSanitizeErrorCases.push({
    ...tc,
    result: { message: safe.message, status: safe.status ?? null },
  })
}

const msAuthorizationUrls = []
for (const tc of [
  {
    label: 'default_common',
    env: msBaseEnv,
    overrides: null,
    params: { state: 'abc+1', redirectUri: 'https://app.example/cb' },
  },
  {
    label: 'scope_override',
    env: msBaseEnv,
    overrides: null,
    params: {
      state: 's',
      redirectUri: 'https://app.example/cb',
      scope: 'openid offline_access Mail.Read',
    },
  },
  {
    label: 'env_tenant',
    env: { ...msBaseEnv, OAUTH_MICROSOFT_TENANT_ID: MS_DIR },
    overrides: null,
    params: { state: 's', redirectUri: 'https://app.example/cb' },
  },
  {
    label: 'override_tenant',
    env: msBaseEnv,
    overrides: { tenantId: 'organizations' },
    params: { state: 's', redirectUri: 'https://app.example/cb' },
  },
  {
    label: 'blank_state',
    env: msBaseEnv,
    overrides: null,
    params: { state: ' ', redirectUri: 'https://app.example/cb' },
  },
]) {
  setMsEnv(tc.env)
  const prov = microsoft.createMicrosoftProvider(tc.overrides ?? undefined)
  let outcome
  try {
    outcome = { url: prov.getAuthorizationUrl(tc.params) }
  } catch (error) {
    outcome = { error: error.message }
  }
  msAuthorizationUrls.push({ ...tc, outcome })
}

const msJwksUrlCases = ['common', 'organizations', MS_DIR, 'tenant(1)!'].map((tenantId) => ({
  tenantId,
  url: microsoft.jwksUrlFor(tenantId),
}))

const msAllowedIssuersCases = [
  ['common', MS_DIR],
  ['common', 'common'],
  ['common', null],
  ['organizations', MS_DIR],
  ['organizations', MS_PERSONAL],
  ['consumers', MS_PERSONAL],
  ['consumers', MS_DIR],
  [MS_OTHER_DIR, MS_DIR],
  [MS_OTHER_DIR, null],
].map(([tenantId, tokenTid]) => ({
  tenantId,
  tokenTid,
  result: microsoft.allowedIssuers(tenantId, tokenTid ?? undefined),
}))

const sampleSigned = signRs256Raw(
  rsaAPrivatePem,
  { alg: 'RS256', kid: 'kid-A', typ: 'JWT' },
  { sub: 'u1' },
)
const [sampleH, sampleP, sampleSig] = sampleSigned.split('.')
const sampleWrongSig = signRs256Raw(
  rsaBPrivatePem,
  { alg: 'RS256', kid: 'kid-A', typ: 'JWT' },
  { sub: 'u1' },
).split('.')[2]

const msVerifyRs256Cases = [
  { label: 'valid_sig', jwk: msJwkA, signingInput: `${sampleH}.${sampleP}`, signature: sampleSig },
  {
    label: 'wrong_key_sig',
    jwk: msJwkA,
    signingInput: `${sampleH}.${sampleP}`,
    signature: sampleWrongSig,
  },
  {
    label: 'non_rsa',
    jwk: { ...msJwkA, kty: 'EC' },
    signingInput: `${sampleH}.${sampleP}`,
    signature: sampleSig,
  },
  {
    label: 'use_enc',
    jwk: { ...msJwkA, use: 'enc' },
    signingInput: `${sampleH}.${sampleP}`,
    signature: sampleSig,
  },
  {
    label: 'alg_rs384',
    jwk: { ...msJwkA, alg: 'RS384' },
    signingInput: `${sampleH}.${sampleP}`,
    signature: sampleSig,
  },
].map((tc) => ({
  ...tc,
  result: microsoft.verifyRs256Signature(tc.jwk, tc.signingInput, tc.signature),
}))

// Microsoft JWKS cache checks
const msJwksCacheChecks = {}
{
  resetObs()
  microsoft.clearJwksCache()
  let calls = 0
  setClient({
    get: async () => {
      calls++
      return { data: { keys: [msJwkA] } }
    },
  })
  let fakeMs = 1_000
  await microsoft.getJwks('common', { now: () => fakeMs })
  await microsoft.getJwks('common', { now: () => fakeMs + 60_000 })
  msJwksCacheChecks.withinTtlCalls = calls
  fakeMs += 60 * 60 * 1000 + 1
  await microsoft.getJwks('common', { now: () => fakeMs })
  msJwksCacheChecks.afterTtlCalls = calls

  // 256-tenant cap
  microsoft.clearJwksCache()
  calls = 0
  await microsoft.getJwks('first-tenant')
  for (let i = 0; i < 256; i++) await microsoft.getJwks(String(i))
  await microsoft.getJwks('255')
  msJwksCacheChecks.capBeforeEvicted = calls
  await microsoft.getJwks('first-tenant')
  msJwksCacheChecks.capAfterEvicted = calls

  // Dedup + 30s rotation cooldown
  microsoft.clearJwksCache()
  calls = 0
  await Promise.all([microsoft.getJwks('common'), microsoft.getJwks('common')])
  await Promise.all([
    microsoft.getJwks('common', { refreshOnMiss: true }),
    microsoft.getJwks('common', { refreshOnMiss: true }),
  ])
  await microsoft.getJwks('common', { refreshOnMiss: true })
  msJwksCacheChecks.dedupAndCooldownCalls = calls

  // Empty keys
  resetObs()
  microsoft.clearJwksCache()
  setClient({ get: async () => ({ data: {} }) })
  msJwksCacheChecks.emptyKeys = await microsoft.getJwks('common')
  msJwksCacheChecks.emptyFailures = failureEvents.map((e) => ({
    name: e.name,
    properties: e.properties,
  }))

  // Fetch failure
  resetObs()
  microsoft.clearJwksCache()
  setClient({
    get: async () => {
      throw new Error('upstream network fail')
    },
  })
  try {
    await microsoft.getJwks('common')
  } catch (e) {
    msJwksCacheChecks.failureError = e.message
  }
  msJwksCacheChecks.failureEvents = failureEvents.map((e) => ({
    name: e.name,
    properties: e.properties,
  }))
}

// Microsoft token & userInfo cases
const msTokenCases = []
for (const tc of [
  {
    label: 'exchange_no_verifier',
    op: 'exchange',
    env: msBaseEnv,
    overrides: null,
    args: ['code+1', 'https://app.example/cb', null],
    step: {
      status: 200,
      body: {
        access_token: 'a-token',
        id_token: 'id-tok',
        refresh_token: 'r-token',
        token_type: 'Bearer',
        expires_in: 3599,
        scope: 'openid email profile User.Read',
      },
    },
  },
  {
    label: 'exchange_with_verifier',
    op: 'exchange',
    env: msBaseEnv,
    overrides: null,
    args: ['code+1', 'https://app.example/cb', 'pkce+ver'],
    step: { status: 200, body: { access_token: 'a-token' } },
  },
  {
    label: 'exchange_missing_access_token',
    op: 'exchange',
    env: msBaseEnv,
    overrides: null,
    args: ['code+1', 'https://app.example/cb', null],
    step: { status: 200, body: { token_type: 'Bearer' } },
  },
  {
    label: 'exchange_invalid_access_token_space',
    op: 'exchange',
    env: msBaseEnv,
    overrides: null,
    args: ['code+1', 'https://app.example/cb', null],
    step: { status: 200, body: { access_token: 'bad token' } },
  },
  {
    label: 'exchange_400_invalid_grant',
    op: 'exchange',
    env: msBaseEnv,
    overrides: null,
    args: ['expired+code', 'https://app.example/cb', null],
    step: { status: 400, body: { error: 'invalid_grant' } },
  },
  {
    label: 'exchange_400_invalid_client',
    op: 'exchange',
    env: msBaseEnv,
    overrides: null,
    args: ['code+1', 'https://app.example/cb', null],
    step: { status: 400, body: { error: 'invalid_client' } },
  },
  {
    label: 'exchange_redacts_secret_code_verifier',
    op: 'exchange',
    env: msBaseEnv,
    overrides: null,
    args: ['code+1', 'https://app.example/cb', 'pkce+test'],
    step: {
      status: 502,
      throwMessage:
        'boom s=super&secret+shhh es=super%26secret%2Bshhh c=code+1 ec=code%2B1 v=pkce+test ev=pkce%2Btest',
    },
  },
  {
    label: 'refresh_happy',
    op: 'refresh',
    env: msBaseEnv,
    overrides: null,
    args: ['old+refresh'],
    step: {
      status: 200,
      body: {
        access_token: 'new-at',
        refresh_token: 'new-rt',
        token_type: 'Bearer',
        expires_in: 3599,
      },
    },
  },
  {
    label: 'refresh_400_invalid_grant',
    op: 'refresh',
    env: msBaseEnv,
    overrides: null,
    args: ['old+refresh'],
    step: { status: 400, body: { error: 'invalid_grant' } },
  },
  {
    label: 'refresh_redacts_secret_and_token',
    op: 'refresh',
    env: msBaseEnv,
    overrides: null,
    args: ['old+refresh'],
    step: { status: 500, throwMessage: 'boom super&secret+shhh old+refresh old%2Brefresh' },
  },
]) {
  resetObs()
  setMsEnv(tc.env)
  const prov = microsoft.createMicrosoftProvider(tc.overrides ?? undefined)
  const requests = []
  setClient({
    post: async (url, body, options) => {
      requests.push({
        url,
        body,
        headers: Object.fromEntries(new Headers(options.headers)),
        redirect: options.redirect,
        timeout: options.timeout,
      })
      return makeResponse(tc.step)
    },
  })
  let outcome
  try {
    const res =
      tc.op === 'exchange'
        ? await prov.exchangeCodeForTokens(tc.args[0], tc.args[1], tc.args[2] ?? undefined)
        : await prov.refreshAccessToken(tc.args[0])
    outcome = { result: res }
  } catch (error) {
    outcome = {
      error: error.message,
      status: error.status ?? null,
      codeRejected: error instanceof microsoft.MicrosoftOAuthCodeRejectedError,
    }
  }
  msTokenCases.push({
    ...tc,
    outcome,
    requests,
    failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
    logLevels: logEntries.map((e) => e.level),
  })
}

const msUserInfoCases = []
for (const tc of [
  {
    label: 'me_mail_and_display_name',
    accessToken: 'at+1',
    step: {
      status: 200,
      body: {
        id: 'AAD-123',
        mail: 'alice@contoso.com',
        userPrincipalName: 'alice@contoso.onmicrosoft.com',
        displayName: 'Alice Example',
      },
    },
  },
  {
    label: 'me_upn_and_given_surname',
    accessToken: 'at+1',
    step: {
      status: 200,
      body: {
        id: 'AAD-456',
        mail: null,
        userPrincipalName: 'bob@contoso.onmicrosoft.com',
        givenName: 'Bob',
        surname: 'Builder',
      },
    },
  },
  {
    label: 'me_missing_id',
    accessToken: 'at+1',
    step: { status: 200, body: {} },
  },
  {
    label: 'me_invalid_token_format',
    accessToken: 'invalid\ntoken',
    step: { status: 200, body: {} },
  },
  {
    label: 'me_redacts_token_and_secret',
    accessToken: 'at+secret',
    step: { status: 401, throwMessage: '401 s=super&secret+shhh t=at+secret et=at%2Bsecret' },
  },
  {
    label: 'me_400_invalid_grant_is_transport_not_grant',
    accessToken: 'at+1',
    step: { status: 400, body: { error: 'invalid_grant' } },
  },
]) {
  resetObs()
  setMsEnv(msBaseEnv)
  const prov = microsoft.createMicrosoftProvider()
  const requests = []
  setClient({
    get: async (url, options) => {
      requests.push({
        url,
        headers: Object.fromEntries(new Headers(options.headers)),
        redirect: options.redirect,
        timeout: options.timeout,
      })
      return makeResponse(tc.step)
    },
  })
  let outcome
  try {
    outcome = { result: await prov.getUserInfo(tc.accessToken) }
  } catch (error) {
    outcome = { error: error.message, status: error.status ?? null }
  }
  msUserInfoCases.push({
    ...tc,
    outcome,
    requests,
    failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
    logLevels: logEntries.map((e) => e.level),
  })
}

// Microsoft verifyMicrosoftIdToken & provider.verifyIdToken cases
const validMsIss = `https://login.microsoftonline.com/${MS_DIR}/v2.0`
const signMs = (
  payload,
  header = { alg: 'RS256', kid: 'kid-A', typ: 'JWT' },
  priv = rsaAPrivatePem,
  overrideSig,
) => signRs256Raw(priv, header, payload, overrideSig)

const baseMsPayload = {
  iss: validMsIss,
  aud: MS_CLIENT_ID,
  sub: 'oid-1',
  exp: nowSec + 600,
  iat: nowSec - 60,
  email: 'alice@contoso.com',
  preferred_username: 'alice@contoso.com',
  name: 'Alice',
  tid: MS_DIR,
  oid: 'obj-1',
}

const msIdTokenCases = []
for (const tc of [
  {
    label: 'valid_common',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs(baseMsPayload),
  },
  {
    label: 'valid_organizations',
    tenantId: 'organizations',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs(baseMsPayload),
  },
  {
    label: 'valid_consumers_personal',
    tenantId: 'consumers',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({
      ...baseMsPayload,
      tid: MS_PERSONAL,
      iss: `https://login.microsoftonline.com/${MS_PERSONAL}/v2.0`,
    }),
  },
  {
    label: 'valid_single_tenant_sts_windows',
    tenantId: MS_OTHER_DIR,
    audience: MS_CLIENT_ID,
    jwksSteps: [
      {
        status: 200,
        body: { keys: [{ ...msJwkA, issuer: `https://sts.windows.net/${MS_OTHER_DIR}/` }] },
      },
    ],
    token: signMs({
      ...baseMsPayload,
      tid: MS_OTHER_DIR,
      iss: `https://sts.windows.net/${MS_OTHER_DIR}/`,
    }),
  },
  {
    label: 'rotation_refresh_succeeds',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [
      { status: 200, body: { keys: [msJwkOld] } },
      { status: 200, body: { keys: [msJwkA] } },
    ],
    token: signMs(baseMsPayload),
  },
  {
    label: 'rotation_disabled_fails',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    refreshOnMiss: false,
    jwksSteps: [{ status: 200, body: { keys: [msJwkOld] } }],
    token: signMs(baseMsPayload),
  },
  {
    label: 'wrong_signature',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs(baseMsPayload, undefined, rsaBPrivatePem),
  },
  {
    label: 'expired',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({ ...baseMsPayload, exp: nowSec - 1 }),
  },
  {
    label: 'future_nbf',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({ ...baseMsPayload, nbf: nowSec + 1 }),
  },
  {
    label: 'invalid_nbf_string',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({ ...baseMsPayload, nbf: 'later' }),
  },
  {
    label: 'wrong_audience',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({ ...baseMsPayload, aud: 'someone-else' }),
  },
  {
    label: 'wrong_issuer',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({ ...baseMsPayload, iss: 'https://evil.example/v2.0' }),
  },
  {
    label: 'cross_tenant_attacker_iss_and_tid',
    tenantId: MS_OTHER_DIR,
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({ ...baseMsPayload, iss: validMsIss, tid: MS_DIR }),
  },
  {
    label: 'cross_tenant_spoofed_iss_attacker_tid',
    tenantId: MS_OTHER_DIR,
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({
      ...baseMsPayload,
      iss: `https://login.microsoftonline.com/${MS_OTHER_DIR}/v2.0`,
      tid: MS_DIR,
    }),
  },
  {
    label: 'key_issuer_mismatch',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [{ ...msJwkA, issuer: validMsIss + '/other' }] } }],
    token: signMs(baseMsPayload),
  },
  {
    label: 'jwk_use_enc',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [{ ...msJwkA, use: 'enc' }] } }],
    token: signMs(baseMsPayload),
  },
  {
    label: 'alg_none',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [],
    token: signMs(baseMsPayload, { alg: 'none', kid: 'kid-A', typ: 'JWT' }, rsaAPrivatePem, ''),
  },
  {
    label: 'malformed_segments',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [],
    token: 'not-a-jwt',
  },
  {
    label: 'empty_segment',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [],
    token: '.abc.def',
  },
  {
    label: 'empty_signature',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [],
    token: signMs(baseMsPayload, { alg: 'RS256', kid: 'kid-A', typ: 'JWT' }, rsaAPrivatePem, ''),
  },
  {
    label: 'missing_kid',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [],
    token: signMs(baseMsPayload, { alg: 'RS256', typ: 'JWT' }),
  },
  {
    label: 'missing_required_sub',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 200, body: { keys: [msJwkA] } }],
    token: signMs({
      iss: validMsIss,
      aud: MS_CLIENT_ID,
      exp: nowSec + 600,
      iat: nowSec - 60,
      tid: MS_DIR,
    }),
  },
  {
    label: 'jwks_failure_signing_key_error',
    tenantId: 'common',
    audience: MS_CLIENT_ID,
    jwksSteps: [{ status: 500, throwMessage: 'JWKS failed client_secret=' + MS_CLIENT_SECRET }],
    token: signMs(baseMsPayload),
  },
]) {
  resetObs()
  microsoft.clearJwksCache()
  let httpCalls = 0
  setClient({
    get: async () => {
      const step = tc.jwksSteps[Math.min(httpCalls, tc.jwksSteps.length - 1)]
      httpCalls++
      return makeResponse(step)
    },
  })
  let outcome
  try {
    const claims = await microsoft.verifyMicrosoftIdToken(
      tc.token,
      { tenantId: tc.tenantId, audience: tc.audience },
      { now: () => nowSec, refreshOnMiss: tc.refreshOnMiss },
    )
    outcome = { claims }
  } catch (error) {
    outcome = { error: error.message }
  }
  msIdTokenCases.push({
    ...tc,
    outcome,
    httpCalls,
    failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
  })
}

// Microsoft verify() cases
const msVerifyCases = []
for (const tc of [
  {
    label: 'verify_happy',
    code: 'code+1',
    verifier: 'pkce+abc',
    redirectUri: 'https://app.example/cb',
    steps: [
      { status: 200, body: { access_token: 'at-1', token_type: 'Bearer' } },
      { status: 200, body: { id: 'AAD-789', mail: 'carol@contoso.com', displayName: 'Carol' } },
    ],
  },
  {
    label: 'verify_app_origin_fallback_and_no_email',
    code: 'code+1',
    verifier: null,
    redirectUri: null,
    steps: [
      { status: 200, body: { access_token: 'at-1', token_type: 'Bearer' } },
      {
        status: 200,
        body: {
          id: 'AAD-999',
          mail: null,
          userPrincipalName: null,
          givenName: 'No',
          surname: 'Mail',
        },
      },
    ],
  },
  {
    label: 'verify_400_invalid_grant_returns_null',
    code: 'bad+code',
    verifier: 'wrong+ver',
    redirectUri: 'https://app.example/cb',
    steps: [{ status: 400, body: { error: 'invalid_grant' } }],
  },
  {
    label: 'verify_infra_error_throws',
    code: 'code+1',
    verifier: null,
    redirectUri: 'https://app.example/cb',
    steps: [{ status: 500, throwMessage: 'socket hang up' }],
  },
  {
    label: 'verify_200_missing_access_token_throws',
    code: 'code+1',
    verifier: null,
    redirectUri: 'https://app.example/cb',
    steps: [{ status: 200, body: { token_type: 'Bearer' } }],
  },
]) {
  resetObs()
  setMsEnv(msBaseEnv)
  const requests = []
  let idx = 0
  setClient({
    post: async (url, body, options) => {
      requests.push({
        method: 'POST',
        url,
        body,
        headers: Object.fromEntries(new Headers(options.headers)),
      })
      return makeResponse(tc.steps[idx++])
    },
    get: async (url, options) => {
      requests.push({
        method: 'GET',
        url,
        headers: Object.fromEntries(new Headers(options.headers)),
      })
      return makeResponse(tc.steps[idx++])
    },
  })
  let outcome
  try {
    outcome = {
      result: await microsoft.verify(
        tc.code,
        tc.verifier ?? undefined,
        tc.redirectUri ?? undefined,
      ),
    }
  } catch (error) {
    outcome = { error: error.message, status: error.status ?? null }
  }
  msVerifyCases.push({
    ...tc,
    outcome,
    requests,
    failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
    logLevels: logEntries.map((e) => e.level),
  })
}

process.stdout.write(
  JSON.stringify({
    apple: {
      constants: appleConstants,
      authorizationUrls: appleAuthorizationUrls,
      clientSecret: {
        csharpVerified: { header: csharpVerifiedRaw.header, payload: csharpVerifiedRaw.payload },
        csharpEscapedVerified: {
          header: csharpEscapedVerifiedRaw.header,
          payload: csharpEscapedVerifiedRaw.payload,
        },
        nodeSigned: {
          token: nodeClientSecret,
          escapedToken: nodeEscapedClientSecret,
          maxLifetimeToken: nodeMaxLifetimeToken,
        },
        errors: appleClientSecretErrors,
      },
      jwkToPem: { validPem, invalidJwkError },
      jwks: appleJwksChecks,
      idTokenCases: appleIdTokenCases,
      tokenCases: appleTokenCases,
      verifyCases: appleVerifyCases,
    },
    microsoft: {
      constants: msConstants,
      resolveConfigCases: msResolveConfigCases,
      sanitizeErrorCases: msSanitizeErrorCases,
      authorizationUrls: msAuthorizationUrls,
      jwksUrlCases: msJwksUrlCases,
      allowedIssuersCases: msAllowedIssuersCases,
      verifyRs256Cases: msVerifyRs256Cases,
      jwksCacheChecks: msJwksCacheChecks,
      tokenCases: msTokenCases,
      userInfoCases: msUserInfoCases,
      idTokenCases: msIdTokenCases,
      verifyCases: msVerifyCases,
    },
  }),
)
