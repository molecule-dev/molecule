import { createSign, generateKeyPairSync } from 'node:crypto'
import { setClient } from '@molecule/api-http'
import * as apple from '@molecule/api-oauth-apple'
import * as google from '@molecule/api-oauth-google'
import * as microsoft from '@molecule/api-oauth-microsoft'
import * as oauthClient from '@molecule/api-oauth-client-generic'

const NOW_SEC = 1_700_000_000
const NOW_MS = NOW_SEC * 1000
const realDateNow = Date.now

const b64url = (value) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')

const signRs256 = (header, payload, privateKey) => {
  const input = `${b64url(header)}.${b64url(payload)}`
  const signer = createSign('RSA-SHA256')
  signer.update(input)
  signer.end()
  return `${input}.${signer.sign(privateKey).toString('base64url')}`
}

const decodeJwt = (token) => {
  const [h, p] = token.split('.')
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString('utf8')),
  }
}

const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const ecPrivPem = ec.privateKey.export({ format: 'pem', type: 'pkcs8' })
const ecPubPem = ec.publicKey.export({ format: 'pem', type: 'spki' })

const rsa1 = generateKeyPairSync('rsa', { modulusLength: 2048 })
const rsa2 = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk1 = { ...rsa1.publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
const jwk2 = { ...rsa2.publicKey.export({ format: 'jwk' }), kid: 'kid-2', alg: 'RS256', use: 'sig' }

const capture = async (fn) => {
  try {
    const value = await fn()
    return { ok: true, value: value === undefined ? null : value }
  } catch (error) {
    return {
      ok: false,
      error: error.message,
      name: error.name,
      ...(typeof error.status === 'number' ? { status: error.status } : {}),
    }
  }
}

const makeHttpClient = (queue, calls) => {
  const respond =
    (method) =>
    async (...args) => {
      calls.push([method, ...args])
      const next = queue.shift()
      if (next?.throwError) throw new Error(next.throwError)
      if (next?.httpError) {
        throw Object.assign(new Error(next.message || 'provider error'), {
          response: next.httpError,
        })
      }
      return { data: next }
    }
  return { get: respond('get'), post: respond('post') }
}

const clearEnvPrefix = (prefix) => {
  for (const key of Object.keys(process.env)) if (key.startsWith(prefix)) delete process.env[key]
}

// 1. Apple
const runApple = async () => {
  clearEnvPrefix('OAUTH_APPLE_')
  delete process.env.APP_ORIGIN
  const env = {
    OAUTH_APPLE_CLIENT_ID: 'com.example.signin',
    OAUTH_APPLE_TEAM_ID: 'TEAM123456',
    OAUTH_APPLE_KEY_ID: 'KEY1234567',
    OAUTH_APPLE_PRIVATE_KEY: ecPrivPem,
    APP_ORIGIN: 'https://app.example',
  }
  const unconfigured = {
    authUrl: await capture(() =>
      apple.getAuthorizationUrl({ state: 'st', redirectUri: 'https://app.example/cb' }),
    ),
    authorizeUrl: apple.getAuthorizeUrl({ state: 'st', redirectUri: 'https://app.example/cb' }),
  }
  Object.assign(process.env, env)
  const urls = {
    defaultScope: apple.getAuthorizationUrl({
      state: 'st +1',
      redirectUri: 'https://app.example/cb',
    }),
    noNameEmail: apple.getAuthorizationUrl({
      state: 'st',
      redirectUri: 'https://app.example/cb',
      scope: 'openid',
      nonce: 'n-1',
    }),
    customMode: apple.getAuthorizationUrl({
      state: 'st',
      redirectUri: 'https://app.example/cb',
      responseMode: 'fragment',
    }),
    blankState: await capture(() =>
      apple.getAuthorizationUrl({ state: '  ', redirectUri: 'https://app.example/cb' }),
    ),
    missingRedirect: await capture(() =>
      apple.getAuthorizationUrl({ state: 'st', redirectUri: '' }),
    ),
    authorizeWithPkce: apple.getAuthorizeUrl({
      state: 'st',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'ignored',
      codeChallengeMethod: 'S256',
    }),
    authorizeOriginFallback: apple.getAuthorizeUrl({ state: 'st' }),
    authorizeBlankState: await capture(() => apple.getAuthorizeUrl({ state: '  ' })),
  }

  Date.now = () => NOW_MS
  const secretJwt = apple.createAppleClientSecret({
    teamId: env.OAUTH_APPLE_TEAM_ID,
    clientId: env.OAUTH_APPLE_CLIENT_ID,
    keyId: env.OAUTH_APPLE_KEY_ID,
    privateKey: ecPrivPem.replace(/\n/g, '\\n'),
    lifetimeSeconds: 600,
  })
  const secretChecks = {
    decoded: decodeJwt(secretJwt),
    missingInput: await capture(() =>
      apple.createAppleClientSecret({
        teamId: '',
        clientId: 'c',
        keyId: 'k',
        privateKey: ecPrivPem,
      }),
    ),
    badLifetimeZero: await capture(() =>
      apple.createAppleClientSecret({
        teamId: 't',
        clientId: 'c',
        keyId: 'k',
        privateKey: ecPrivPem,
        lifetimeSeconds: 0,
      }),
    ),
    badLifetimeHigh: await capture(() =>
      apple.createAppleClientSecret({
        teamId: 't',
        clientId: 'c',
        keyId: 'k',
        privateKey: ecPrivPem,
        lifetimeSeconds: 15777001,
      }),
    ),
    badKey: await capture(() =>
      apple.createAppleClientSecret({
        teamId: 't',
        clientId: 'c',
        keyId: 'k',
        privateKey: 'not-a-key',
      }),
    ),
  }

  const baseClaims = {
    iss: 'https://appleid.apple.com',
    aud: env.OAUTH_APPLE_CLIENT_ID,
    sub: 'apple-user-1',
    iat: NOW_SEC - 10,
    exp: NOW_SEC + 300,
    email: 'ada@example.test',
    email_verified: 'true',
  }
  const tokens = {
    valid: signRs256({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' }, baseClaims, rsa1.privateKey),
    boolVerified: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { ...baseClaims, email_verified: true },
      rsa1.privateKey,
    ),
    unverified: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { ...baseClaims, email_verified: 'false' },
      rsa1.privateKey,
    ),
    noEmail: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      {
        iss: baseClaims.iss,
        aud: baseClaims.aud,
        sub: 'apple-sub-only',
        iat: baseClaims.iat,
        exp: baseClaims.exp,
      },
      rsa1.privateKey,
    ),
    rotated: signRs256({ alg: 'RS256', kid: 'kid-2', typ: 'JWT' }, baseClaims, rsa2.privateKey),
    wrongSig: signRs256({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' }, baseClaims, rsa2.privateKey),
    expired: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { ...baseClaims, exp: NOW_SEC - 1 },
      rsa1.privateKey,
    ),
    wrongAud: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { ...baseClaims, aud: 'other.app' },
      rsa1.privateKey,
    ),
    wrongIss: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { ...baseClaims, iss: 'https://evil.example' },
      rsa1.privateKey,
    ),
    wrongAlg: signRs256({ alg: 'HS256', kid: 'kid-1', typ: 'JWT' }, baseClaims, rsa1.privateKey),
    missingKid: signRs256({ alg: 'RS256', typ: 'JWT' }, baseClaims, rsa1.privateKey),
    unknownKid: signRs256(
      { alg: 'RS256', kid: 'kid-999', typ: 'JWT' },
      baseClaims,
      rsa1.privateKey,
    ),
    missingSub: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { iss: baseClaims.iss, aud: baseClaims.aud, iat: baseClaims.iat, exp: baseClaims.exp },
      rsa1.privateKey,
    ),
    missingIat: signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { iss: baseClaims.iss, aud: baseClaims.aud, sub: 'u1', exp: baseClaims.exp },
      rsa1.privateKey,
    ),
  }

  const verifyIdCases = []
  const runIdCase = async (name, token, jwksReplies, dropClientId = false) => {
    apple.resetJwksCache()
    const calls = []
    setClient(makeHttpClient([...jwksReplies], calls))
    if (dropClientId) delete process.env.OAUTH_APPLE_CLIENT_ID
    const outcome = await capture(() => apple.verifyIdToken(token))
    if (dropClientId) process.env.OAUTH_APPLE_CLIENT_ID = env.OAUTH_APPLE_CLIENT_ID
    verifyIdCases.push({ name, token, jwksReplies, dropClientId, calls, outcome })
  }

  await runIdCase('valid', tokens.valid, [{ keys: [jwk1] }])
  await runIdCase('rotated', tokens.rotated, [{ keys: [jwk1] }, { keys: [jwk1, jwk2] }])
  await runIdCase('empty', '', [])
  await runIdCase('noClientId', tokens.valid, [], true)
  await runIdCase('malformed', 'not-a-jwt', [])
  await runIdCase('missingKid', tokens.missingKid, [])
  await runIdCase('wrongAlg', tokens.wrongAlg, [])
  await runIdCase('unknownKid', tokens.unknownKid, [{ keys: [jwk1] }, { keys: [jwk1] }])
  await runIdCase('invalidJwk', tokens.valid, [{ keys: [{ ...jwk1, kty: 'EC' }] }])
  await runIdCase('wrongSig', tokens.wrongSig, [{ keys: [jwk1] }])
  await runIdCase('expired', tokens.expired, [{ keys: [jwk1] }])
  await runIdCase('wrongAud', tokens.wrongAud, [{ keys: [jwk1] }])
  await runIdCase('wrongIss', tokens.wrongIss, [{ keys: [jwk1] }])
  await runIdCase('missingSub', tokens.missingSub, [{ keys: [jwk1] }])
  await runIdCase('missingIat', tokens.missingIat, [{ keys: [jwk1] }])
  await runIdCase('jwksError', tokens.valid, [{ throwError: 'network boom' }])

  const tokenOps = []
  const runOp = async (op, args, replies) => {
    apple.resetJwksCache()
    const calls = []
    setClient(makeHttpClient([...replies], calls))
    const outcome = await capture(() => apple[op](...args))
    const normalizedCalls = calls.map(([method, url, body, opts]) => {
      if (method === 'post' && typeof body === 'string') {
        const sp = new URLSearchParams(body)
        const cs = sp.get('client_secret')
        sp.delete('client_secret')
        return {
          method,
          url,
          params: Object.fromEntries(sp),
          clientSecretDecoded: cs ? decodeJwt(cs) : null,
          opts,
        }
      }
      return { method, url, opts: body }
    })
    tokenOps.push({ op, args, replies, calls: normalizedCalls, outcome })
  }

  await runOp(
    'exchangeCodeForTokens',
    ['code/1', 'https://app.example/cb'],
    [
      {
        access_token: 'at-1',
        expires_in: 3600,
        id_token: tokens.valid,
        refresh_token: 'rt-1',
        token_type: 'Bearer',
      },
    ],
  )
  await runOp('exchangeCodeForTokens', ['code/2'], [{ access_token: 'at-1' }])
  await runOp(
    'exchangeCodeForTokens',
    ['code/bad'],
    [
      {
        httpError: { status: 400, data: { error: 'invalid_grant' } },
        message: 'bad code/bad code%2Fbad',
      },
    ],
  )
  await runOp(
    'refreshAccessToken',
    ['rt/1'],
    [{ access_token: 'at-2', expires_in: 3600, token_type: 'Bearer' }],
  )
  await runOp('refreshAccessToken', ['rt/bad'], [{ access_token: '' }])
  await runOp(
    'verify',
    ['code/ok', 'ignored-verifier', 'https://app.example/cb'],
    [
      { access_token: 'at-1', expires_in: 3600, id_token: tokens.valid, token_type: 'Bearer' },
      { keys: [jwk1] },
    ],
  )
  await runOp(
    'verify',
    ['code/bool'],
    [
      {
        access_token: 'at-1',
        expires_in: 3600,
        id_token: tokens.boolVerified,
        token_type: 'Bearer',
      },
      { keys: [jwk1] },
    ],
  )
  await runOp(
    'verify',
    ['code/unverified'],
    [
      { access_token: 'at-1', expires_in: 3600, id_token: tokens.unverified, token_type: 'Bearer' },
      { keys: [jwk1] },
    ],
  )
  await runOp(
    'verify',
    ['code/noemail'],
    [
      { access_token: 'at-1', expires_in: 3600, id_token: tokens.noEmail, token_type: 'Bearer' },
      { keys: [jwk1] },
    ],
  )
  await runOp(
    'verify',
    ['code/rejected'],
    [{ httpError: { status: 400, data: { error: 'invalid_grant' } } }],
  )
  await runOp(
    'verify',
    ['code/leak'],
    [{ httpError: { status: 500, data: {} }, message: 'upstream failed code/leak code%2Fleak' }],
  )

  Date.now = realDateNow
  return {
    nowSec: NOW_SEC,
    env,
    keys: { ecPrivPem, ecPubPem, jwk1, jwk2, jwk1Pem: apple.jwkToPem(jwk1) },
    unconfigured,
    urls,
    secretChecks,
    verifyIdCases,
    tokenOps,
  }
}

// 2. Google
const runGoogle = async () => {
  clearEnvPrefix('OAUTH_GOOGLE_')
  delete process.env.APP_ORIGIN
  const env = {
    APP_ORIGIN: 'https://app.example',
    OAUTH_GOOGLE_CLIENT_ID: 'google client',
    OAUTH_GOOGLE_CLIENT_SECRET: 'g-secret & key',
  }
  const redirectUri = 'https://app.example/callback?test=1'
  const proof = { state: 'value +/&', redirectUri, codeChallenge: 'example/sum' }
  const missingUrl = google.getAuthorizeUrl(proof)
  Object.assign(process.env, env)
  const urls = [missingUrl]
  for (const params of [
    proof,
    { state: 'abc' },
    { ...proof, codeChallengeMethod: 'plain' },
    { state: '  ' },
  ]) {
    urls.push(await capture(() => google.getAuthorizeUrl(params)))
  }
  process.env.OAUTH_GOOGLE_AUTHORIZE_URL = 'https://proxy.example/auth?extra=1'
  urls.push(await capture(() => google.getAuthorizeUrl(proof)))
  process.env.OAUTH_GOOGLE_AUTHORIZE_URL = 'https://user:pass@proxy.example/auth'
  urls.push(await capture(() => google.getAuthorizeUrl(proof)))
  delete process.env.OAUTH_GOOGLE_AUTHORIZE_URL

  const tests = []
  const token = { access_token: 'google-token' }
  const scenarios = [
    {
      args: ['code/1', 'verifier/1', redirectUri],
      answers: [
        token,
        {
          sub: 'g-1',
          email: 'ada@example.test',
          email_verified: true,
          name: 'Ada',
          picture: 'https://img/a.png',
        },
      ],
    },
    {
      args: ['code/2'],
      answers: [
        token,
        {
          sub: 'g-2',
          email: 'legacy@example.test',
          verified_email: true,
          given_name: 'Grace',
          family_name: 'Hopper',
        },
      ],
    },
    {
      args: ['code/3'],
      answers: [token, { sub: 'g-3', email: 'unv@example.test', email_verified: false }],
    },
    { args: ['code/4'], answers: [token, { sub: 'g-4' }] },
    { args: ['code/5'], answers: [{ error: 'invalid_grant' }] },
    { args: ['code/6'], answers: [{}] },
    { args: ['code/7'], answers: [{ access_token: 'bad token' }] },
    { args: ['code/8'], answers: [token, { sub: '   ' }] },
    {
      args: ['code/9'],
      answers: [{ httpError: { status: 400, data: { error: 'invalid_grant' } } }],
    },
    {
      args: ['code/10', 'ver/10'],
      answers: [
        token,
        {
          httpError: { status: 500, data: {} },
          message: 'google-token g-secret+%26+key code%2F10 ver%2F10',
        },
      ],
    },
  ]
  for (const scenario of scenarios) {
    const calls = []
    setClient(makeHttpClient([...scenario.answers], calls))
    const outcome = await capture(() => google.verify(...scenario.args))
    tests.push({ ...scenario, calls, outcome })
  }
  return { env, proof, urls, tests }
}

// 3. Microsoft
const runMicrosoft = async () => {
  clearEnvPrefix('OAUTH_MICROSOFT_')
  delete process.env.APP_ORIGIN
  const tenantGuid = '11111111-2222-3333-4444-555555555555'
  const otherGuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const personalGuid = '9188040d-6c67-4c5b-b112-36a304b66dad'
  const env = {
    APP_ORIGIN: 'https://app.example',
    OAUTH_MICROSOFT_CLIENT_ID: 'ms-client-id',
    OAUTH_MICROSOFT_CLIENT_SECRET: 'ms-secret & key',
    OAUTH_MICROSOFT_TENANT_ID: 'common',
  }
  const missingAuthorize = microsoft.getAuthorizeUrl({ state: 'st' })
  Object.assign(process.env, env)

  const issuers = {
    single: microsoft.allowedIssuers(tenantGuid),
    commonValid: microsoft.allowedIssuers('common', tenantGuid),
    commonInvalid: microsoft.allowedIssuers('common', 'not-a-guid'),
    orgsWork: microsoft.allowedIssuers('organizations', tenantGuid),
    orgsPersonal: microsoft.allowedIssuers('organizations', personalGuid),
    consumersPersonal: microsoft.allowedIssuers('consumers', personalGuid),
    consumersWork: microsoft.allowedIssuers('consumers', tenantGuid),
  }

  const urls = {
    missingAuthorize,
    jwksUrl: microsoft.jwksUrlFor(tenantGuid),
    authorizeDefault: microsoft.getAuthorizeUrl({
      state: 'st +1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'chal/1',
    }),
    authorizePlain: microsoft.getAuthorizeUrl({
      state: 'st',
      codeChallenge: 'chal',
      codeChallengeMethod: 'plain',
    }),
    authorizeBlank: await capture(() => microsoft.getAuthorizeUrl({ state: '  ' })),
    authorizationCustom: microsoft
      .createMicrosoftProvider({
        tenantId: tenantGuid,
        clientId: 'custom-id',
        defaultScope: 'openid User.Read',
      })
      .getAuthorizationUrl({ state: 's1', redirectUri: 'https://app.example/cb' }),
    authorizationOverrideScope: microsoft.provider.getAuthorizationUrl({
      state: 's2',
      redirectUri: 'https://app.example/cb',
      scope: 'openid email',
    }),
  }

  const msJwk1 = { ...jwk1, issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }
  const msJwk2 = { ...jwk2, issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }
  const msClaims = {
    sub: 'ms-sub-1',
    iss: `https://login.microsoftonline.com/${tenantGuid}/v2.0`,
    aud: env.OAUTH_MICROSOFT_CLIENT_ID,
    exp: NOW_SEC + 300,
    iat: NOW_SEC - 10,
    tid: tenantGuid,
    oid: 'oid-1',
    email: 'ada@contoso.test',
    preferred_username: 'ada@contoso.onmicrosoft.com',
    name: 'Ada Lovelace',
  }
  const msTokens = {
    valid: signRs256({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' }, msClaims, rsa1.privateKey),
    rotated: signRs256({ alg: 'RS256', kid: 'kid-2', typ: 'JWT' }, msClaims, rsa2.privateKey),
    badSig: signRs256({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' }, msClaims, rsa2.privateKey),
    noAlg: signRs256({ kid: 'kid-1' }, msClaims, rsa1.privateKey),
    hs256: signRs256({ alg: 'HS256', kid: 'kid-1' }, msClaims, rsa1.privateKey),
    noKid: signRs256({ alg: 'RS256' }, msClaims, rsa1.privateKey),
    expired: signRs256(
      { alg: 'RS256', kid: 'kid-1' },
      { ...msClaims, exp: NOW_SEC },
      rsa1.privateKey,
    ),
    futureNbf: signRs256(
      { alg: 'RS256', kid: 'kid-1' },
      { ...msClaims, nbf: NOW_SEC + 60 },
      rsa1.privateKey,
    ),
    badNbf: signRs256(
      { alg: 'RS256', kid: 'kid-1' },
      { ...msClaims, nbf: 'nope' },
      rsa1.privateKey,
    ),
    wrongAud: signRs256(
      { alg: 'RS256', kid: 'kid-1' },
      { ...msClaims, aud: 'other' },
      rsa1.privateKey,
    ),
    wrongIss: signRs256(
      { alg: 'RS256', kid: 'kid-1' },
      { ...msClaims, iss: 'https://evil.test' },
      rsa1.privateKey,
    ),
    otherTenant: signRs256(
      { alg: 'RS256', kid: 'kid-1' },
      { ...msClaims, tid: otherGuid, iss: `https://login.microsoftonline.com/${tenantGuid}/v2.0` },
      rsa1.privateKey,
    ),
    missingClaims: signRs256(
      { alg: 'RS256', kid: 'kid-1' },
      { sub: '  ', iss: msClaims.iss },
      rsa1.privateKey,
    ),
  }

  const sigParts = msTokens.valid.split('.')
  const sigChecks = {
    valid: microsoft.verifyRs256Signature(msJwk1, `${sigParts[0]}.${sigParts[1]}`, sigParts[2]),
    badKeyType: microsoft.verifyRs256Signature(
      { ...msJwk1, kty: 'EC' },
      `${sigParts[0]}.${sigParts[1]}`,
      sigParts[2],
    ),
    badSig: microsoft.verifyRs256Signature(
      msJwk1,
      `${sigParts[0]}.${sigParts[1]}`,
      msTokens.badSig.split('.')[2],
    ),
    invalidSeg: await capture(() => microsoft.verifyRs256Signature(msJwk1, 'a.b', 'bad+seg!')),
  }

  const idCases = []
  const runMsId = async (name, token, cfg, replies) => {
    microsoft.clearJwksCache()
    const calls = []
    setClient(makeHttpClient([...replies], calls))
    const outcome = await capture(() =>
      microsoft.verifyMicrosoftIdToken(token, cfg, { now: () => NOW_SEC }),
    )
    idCases.push({ name, token, cfg, replies, calls, outcome })
  }

  const commonCfg = { tenantId: 'common', audience: env.OAUTH_MICROSOFT_CLIENT_ID }
  const singleCfg = { tenantId: tenantGuid, audience: env.OAUTH_MICROSOFT_CLIENT_ID }
  await runMsId('validCommon', msTokens.valid, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('validSingle', msTokens.valid, singleCfg, [{ keys: [jwk1] }])
  await runMsId('rotated', msTokens.rotated, commonCfg, [
    { keys: [msJwk1] },
    { keys: [msJwk1, msJwk2] },
  ])
  await runMsId('twoSegs', 'a.b', commonCfg, [])
  await runMsId('emptySeg', '.b.c', commonCfg, [])
  await runMsId('emptySig', `${sigParts[0]}.${sigParts[1]}.`, commonCfg, [])
  await runMsId('noAlg', msTokens.noAlg, commonCfg, [])
  await runMsId('hs256', msTokens.hs256, commonCfg, [])
  await runMsId('noKid', msTokens.noKid, commonCfg, [])
  await runMsId('unknownKid', msTokens.rotated, commonCfg, [{ keys: [msJwk1] }, { keys: [msJwk1] }])
  await runMsId('badSig', msTokens.badSig, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('missingClaims', msTokens.missingClaims, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('expired', msTokens.expired, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('futureNbf', msTokens.futureNbf, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('badNbf', msTokens.badNbf, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('wrongAud', msTokens.wrongAud, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('wrongIss', msTokens.wrongIss, commonCfg, [{ keys: [msJwk1] }])
  await runMsId('tenantMismatch', msTokens.otherTenant, singleCfg, [{ keys: [jwk1] }])
  await runMsId('keyIssuerMismatch', msTokens.valid, commonCfg, [{ keys: [jwk1] }])
  await runMsId('jwksTransportError', msTokens.valid, commonCfg, [{ throwError: 'socket fail' }])

  const flowCases = []
  const runFlow = async (op, args, replies) => {
    const calls = []
    setClient(makeHttpClient([...replies], calls))
    const fn = op === 'verify' ? microsoft.verify : microsoft.provider[op]
    const outcome = await capture(() => fn(...args))
    flowCases.push({ op, args, replies, calls, outcome })
  }

  await runFlow(
    'exchangeCodeForTokens',
    ['ms-code/1', 'https://app.example/cb', 'pkce/1'],
    [
      {
        access_token: 'ms-at',
        id_token: 'ms-id',
        refresh_token: 'ms-rt',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid',
      },
    ],
  )
  await runFlow(
    'exchangeCodeForTokens',
    ['ms-code/bad', 'https://app.example/cb'],
    [
      {
        httpError: { status: 400, data: { error: 'invalid_grant' } },
        message: 'bad ms-code/bad ms-secret+%26+key',
      },
    ],
  )
  await runFlow('exchangeCodeForTokens', ['ms-code/empty', 'https://app.example/cb'], [{}])
  await runFlow(
    'refreshAccessToken',
    ['ms-rt/1'],
    [{ access_token: 'ms-at-2', refresh_token: 'ms-rt-2', expires_in: 1800 }],
  )
  await runFlow(
    'getUserInfo',
    ['ms-at'],
    [{ id: 'u-1', mail: 'ada@contoso.test', displayName: 'Ada Lovelace' }],
  )
  await runFlow(
    'getUserInfo',
    ['ms-at'],
    [
      {
        id: 'u-2',
        mail: null,
        userPrincipalName: 'grace@contoso.test',
        givenName: 'Grace',
        surname: 'Hopper',
      },
    ],
  )
  await runFlow('getUserInfo', ['bad token'], [])
  await runFlow('getUserInfo', ['ms-at'], [{ id: '   ' }])
  await runFlow(
    'verify',
    ['ms-code/ok', 'pkce/1', 'https://app.example/cb'],
    [
      { access_token: 'ms-at', token_type: 'Bearer' },
      { id: 'u-1', mail: 'ada@contoso.test', displayName: 'Ada Lovelace' },
    ],
  )
  await runFlow(
    'verify',
    ['ms-code/rejected'],
    [{ httpError: { status: 400, data: { error: 'invalid_grant' } } }],
  )

  return {
    nowSec: NOW_SEC,
    env,
    tenantGuid,
    msJwk1,
    msJwk2,
    issuers,
    urls,
    sigChecks,
    idCases,
    flowCases,
  }
}

// 4. OAuth client generic
const runOAuthClientGeneric = async () => {
  Date.now = () => NOW_MS
  const configErrors = {
    zeroTimeout: await capture(() => oauthClient.createProvider({ timeout: 0 })),
    negTimeout: await capture(() => oauthClient.createProvider({ timeout: -5 })),
    badAuth: await capture(() => oauthClient.createProvider({ clientAuthMethod: 'query' })),
  }

  const oauthConfig = {
    id: 'demo',
    clientId: 'cli id',
    clientSecret: 'sec&ret',
    authorizationUrl: 'https://auth.example/authorize?prompt=consent',
    tokenUrl: 'https://auth.example/token',
    revocationUrl: 'https://auth.example/revoke',
    redirectUri: 'https://app.example/cb',
    scopes: ['read', 'write'],
  }

  const bodyProvider = oauthClient.createProvider({ timeout: 2500, userAgent: 'custom-agent/2.0' })
  const headerProvider = oauthClient.createProvider({
    timeout: 2500,
    userAgent: 'custom-agent/2.0',
    clientAuthMethod: 'header',
  })

  const authUrls = {
    basic: bodyProvider.getAuthorizationUrl(oauthConfig, {
      state: 'st 1',
      codeChallenge: 'ch/1',
      additionalParams: { access_type: 'offline' },
    }),
    customDelimiter: bodyProvider.getAuthorizationUrl(
      { ...oauthConfig, scopeDelimiter: ',' },
      { codeChallenge: 'ch', codeChallengeMethod: 'plain' },
    ),
    invalidUrl: await capture(() =>
      bodyProvider.getAuthorizationUrl({ ...oauthConfig, authorizationUrl: 'not a url' }),
    ),
    userinfoUrl: await capture(() =>
      bodyProvider.getAuthorizationUrl({
        ...oauthConfig,
        authorizationUrl: 'https://u:p@auth.example/auth',
      }),
    ),
  }

  const cases = []
  const runCase = async (mode, op, args, reply) => {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        headers: init.headers,
        body: init.body ?? null,
        redirect: init.redirect,
      })
      if (reply.throwError) throw new TypeError(reply.throwError)
      return new Response(reply.body ?? '', {
        status: reply.status ?? 200,
        headers: reply.headers ?? {},
      })
    }
    const prov = mode === 'header' ? headerProvider : bodyProvider
    const outcome = await capture(() => prov[op](...args))
    cases.push({ mode, op, args, reply, calls, outcome })
  }

  await runCase(
    'body',
    'getToken',
    [oauthConfig, 'code 1', { codeVerifier: 'ver 1', additionalParams: { audience: 'api' } }],
    {
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read write',
      }),
    },
  )
  await runCase('header', 'getToken', [oauthConfig, 'code 2'], {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'access_token=at-form&expires_in=120&scope=read',
  })
  await runCase('body', 'getToken', [oauthConfig, 'code 3'], {
    headers: { 'content-type': 'application/json' },
    body: '{bad json',
  })
  await runCase('body', 'getToken', [oauthConfig, 'code 4'], {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ error: 'invalid_grant' }),
  })
  await runCase('body', 'getToken', [oauthConfig, 'code 5'], {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token_type: 'Bearer' }),
  })
  await runCase('body', 'getToken', [oauthConfig, 'code 6'], {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ access_token: 'at', expires_in: '3600abc' }),
  })
  await runCase('body', 'getToken', [oauthConfig, 'code 7'], {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ access_token: 'at', expires_in: -10 }),
  })
  await runCase('body', 'getToken', [oauthConfig, 'code 8'], { status: 400, body: 'bad' })
  await runCase(
    'body',
    'getToken',
    [{ ...oauthConfig, tokenUrl: 'ftp://auth.example/token' }, 'code 9'],
    {},
  )
  await runCase('body', 'refreshToken', [oauthConfig, 'rt-1'], {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      access_token: 'at-refreshed',
      refresh_token: 'rt-2',
      expires_in: '1800',
    }),
  })
  await runCase('header', 'refreshToken', [oauthConfig, 'rt-2'], {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ access_token: 'at-refreshed-hdr' }),
  })
  const tokens = { accessToken: 'at-1', tokenType: 'Bearer' }
  await runCase('body', 'request', [tokens, 'https://api.example/me'], {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'u1', ok: true }),
  })
  await runCase(
    'body',
    'request',
    [
      tokens,
      'https://api.example/items',
      { method: 'POST', body: { title: 'hi' }, headers: { 'X-Test': '1' } },
    ],
    { headers: { 'content-type': 'text/plain' }, body: 'created' },
  )
  await runCase(
    'body',
    'request',
    [
      tokens,
      'https://api.example/raw',
      { method: 'PUT', body: 'hello', contentType: 'text/plain' },
    ],
    { headers: { 'content-type': 'application/json' }, body: 'not-json' },
  )
  await runCase('body', 'request', [tokens, 'https://api.example/denied'], {
    status: 403,
    body: 'nope',
  })
  await runCase('body', 'revokeToken', [oauthConfig, 'rt-1'], { status: 200, body: '' })
  await runCase('header', 'revokeToken', [oauthConfig, 'rt-1'], { status: 200, body: '' })
  await runCase('body', 'revokeToken', [{ ...oauthConfig, revocationUrl: undefined }, 'rt-1'], {})
  await runCase('body', 'revokeToken', [oauthConfig, 'rt-1'], { status: 500, body: 'err' })

  Date.now = realDateNow
  return { nowMs: NOW_MS, oauthConfig, configErrors, authUrls, cases }
}

const output = {
  apple: await runApple(),
  google: await runGoogle(),
  microsoft: await runMicrosoft(),
  oauthClientGeneric: await runOAuthClientGeneric(),
}

process.stdout.write(JSON.stringify(output))
