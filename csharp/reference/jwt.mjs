import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'

const input = JSON.parse(await readStdin(process.stdin))

if (input.mode === 'contract') {
  const {
    rsaPrivate,
    rsaPublic,
    ec256Private,
    ec256Public,
    ec384Private,
    ec384Public,
    ec512Private,
    ec512Public,
    hsSecret,
    csharpTokens,
  } = input
  process.env.JWT_PRIVATE_KEY = rsaPrivate
  process.env.JWT_PUBLIC_KEY = rsaPublic
  delete process.env.JWT_EXPIRES_TIME
  delete process.env.JWT_REFRESH_TIME
  delete process.env.JWT_ALGORITHM

  const jwt = await import('@molecule/api-jwt')
  const session = await import('@molecule/api-jwt/session.js')
  const { provider, jwtJsonwebtokenSecretDefinitions } =
    await import('@molecule/api-jwt-jsonwebtoken')
  const { createProvider: createWebCrypto } = await import('@molecule/api-jwt-webcrypto')
  const { unbond } = await import('@molecule/api-bond')

  const captureError = (fn) => {
    try {
      fn()
      return null
    } catch (e) {
      return e.message
    }
  }

  // Verify C#-signed tokens across all 12 algorithms
  const keyMap = {
    RS256: rsaPublic,
    RS384: rsaPublic,
    RS512: rsaPublic,
    PS256: rsaPublic,
    PS384: rsaPublic,
    PS512: rsaPublic,
    HS256: hsSecret,
    HS384: hsSecret,
    HS512: hsSecret,
    ES256: ec256Public,
    ES384: ec384Public,
    ES512: ec512Public,
  }
  const privMap = {
    RS256: rsaPrivate,
    RS384: rsaPrivate,
    RS512: rsaPrivate,
    PS256: rsaPrivate,
    PS384: rsaPrivate,
    PS512: rsaPrivate,
    HS256: hsSecret,
    HS384: hsSecret,
    HS512: hsSecret,
    ES256: ec256Private,
    ES384: ec384Private,
    ES512: ec512Private,
  }

  const verifiedFromCsharp = {}
  const signedByJs = {}
  for (const [alg, token] of Object.entries(csharpTokens)) {
    const v = provider.verify(token, { algorithms: [alg] }, keyMap[alg])
    assert.equal(v.alg, alg)
    assert.equal(v.role, 'admin')
    verifiedFromCsharp[alg] = v
    signedByJs[alg] = provider.sign(
      { alg, from: 'js', nested: { ok: true } },
      { algorithm: alg, expiresIn: '15m' },
      privMap[alg],
    )
  }

  // Default HS256 when alg unset
  const defaultHs = provider.sign({ sub: 'default-hs' }, {}, hsSecret)
  const defaultHsDecoded = provider.decode(defaultHs, { complete: true })
  assert.equal(defaultHsDecoded.header.alg, 'HS256')

  // Header-only alg adoption + kid + custom header + rich claims
  const richToken = provider.sign(
    { role: 'editor' },
    {
      expiresIn: '15m',
      notBefore: 0,
      audience: ['app', 'admin'],
      issuer: 'https://issuer.test',
      subject: 'user-42',
      jwtid: 'jti-99',
      keyid: 'kid-1',
      header: { alg: 'HS384', 'x-custom': 'yes' },
    },
    hsSecret,
  )
  const richComplete = provider.verify(
    richToken,
    {
      algorithms: ['HS384'],
      audience: 'admin',
      issuer: ['https://other.test', 'https://issuer.test'],
      subject: 'user-42',
      maxAge: '1h',
      complete: true,
    },
    hsSecret,
  )

  // Validation error messages
  const signErrors = {
    missingKey: captureError(() => provider.sign({ a: 1 }, { algorithm: 'HS256' })),
    protoHeader: captureError(() =>
      provider.sign(
        { a: 1 },
        { algorithm: 'HS256', header: JSON.parse('{"__proto__":{"x":1}}') },
        hsSecret,
      ),
    ),
    noneAlg: captureError(() => provider.sign({ a: 1 }, { algorithm: 'none' }, hsSecret)),
    badAlg: captureError(() => provider.sign({ a: 1 }, { algorithm: 'RS128' }, rsaPrivate)),
    headerAlgMismatch: captureError(() =>
      provider.sign({ a: 1 }, { algorithm: 'HS256', header: { alg: 'HS512' } }, hsSecret),
    ),
    expConflict: captureError(() =>
      provider.sign(
        { a: 1, exp: Math.floor(Date.now() / 1000) + 60 },
        { algorithm: 'HS256', expiresIn: 60 },
        hsSecret,
      ),
    ),
  }

  const validHs = provider.sign({ a: 1 }, { algorithm: 'HS256', expiresIn: 60 }, hsSecret)
  const expiredHs = provider.sign({ a: 1 }, { algorithm: 'HS256', expiresIn: -10 }, hsSecret)
  const futureHs = provider.sign({ a: 1 }, { algorithm: 'HS256', notBefore: 3600 }, hsSecret)
  const verifyErrors = {
    missingKey: captureError(() => provider.verify(validHs, { algorithms: ['HS256'] })),
    emptyAlgs: captureError(() => provider.verify(validHs, { algorithms: [] }, hsSecret)),
    noneAlgs: captureError(() => provider.verify(validHs, { algorithms: ['none'] }, hsSecret)),
    badIssuer: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], issuer: '   ' }, hsSecret),
    ),
    badIssuerArray: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], issuer: ['ok', ''] }, hsSecret),
    ),
    badAudience: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], audience: [] }, hsSecret),
    ),
    badSubject: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], subject: '' }, hsSecret),
    ),
    badMaxAge: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], maxAge: '' }, hsSecret),
    ),
    badMaxAgeNaN: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], maxAge: Number.NaN }, hsSecret),
    ),
    negClockTol: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], clockTolerance: -1 }, hsSecret),
    ),
    ignoreExpRefused: captureError(() =>
      provider.verify(expiredHs, { algorithms: ['HS256'], ignoreExpiration: true }, hsSecret),
    ),
    ignoreNbfRefused: captureError(() =>
      provider.verify(futureHs, { algorithms: ['HS256'], ignoreNotBefore: true }, hsSecret),
    ),
    maxAgeZeroRejected: captureError(() =>
      provider.verify(validHs, { algorithms: ['HS256'], maxAge: 0 }, hsSecret),
    ),
  }

  // Decode edge cases
  const rawNonJson =
    Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url') +
    '.' +
    Buffer.from('plain-text').toString('base64url') +
    '.sig'
  const decodeCases = {
    malformedEmpty: provider.decode(''),
    malformedTwo: provider.decode('a.b'),
    malformedHeader: provider.decode('not-json.e30.sig'),
    rawDefault: provider.decode(rawNonJson),
    rawComplete: provider.decode(rawNonJson, { complete: true }),
    completeKeys: Object.keys(provider.decode(validHs, { complete: true })),
  }

  // Core facade + session.ts dispatch
  jwt.setProvider(provider)
  assert.equal(jwt.hasProvider(), true)
  const syncSessionTok = session.signSync({ userId: 'u-sync' })
  const syncSessionVerified = await session.verify(syncSessionTok)
  assert.equal(syncSessionVerified.userId, 'u-sync')

  const webProvider = createWebCrypto({ secret: hsSecret, expiresInSeconds: 120 })
  session.setAsyncProvider(webProvider)
  const asyncSignSyncErr = captureError(() => session.signSync({ userId: 'u-async' }))
  const asyncSessionTok = await session.sign({ userId: 'u-async' })
  const asyncSessionVerified = await session.verify(asyncSessionTok)
  const asyncSessionDecoded = await session.decode(asyncSessionTok)
  assert.equal(asyncSessionVerified.userId, 'u-async')
  assert.equal(asyncSessionDecoded.userId, 'u-async')
  unbond('jwt')

  // Generate key pair check
  const generated = jwt.generateKeyPairSync()
  assert.ok(generated.publicKey.includes('BEGIN PUBLIC KEY'))
  assert.ok(generated.privateKey.includes('BEGIN PRIVATE KEY'))

  console.log(
    JSON.stringify({
      defaults: {
        algorithm: jwt.JWT_ALGORITHM,
        expiresTime: jwt.JWT_EXPIRES_TIME,
        refreshTime: jwt.JWT_REFRESH_TIME,
      },
      signedByJs,
      defaultHs,
      richToken,
      richComplete,
      signErrors,
      verifyErrors,
      decodeCases,
      asyncSignSyncErr,
      secrets: jwtJsonwebtokenSecretDefinitions,
    }),
  )
} else {
  // Short-lived test material from the local xUnit caller. No ambient signing credentials.
  const { key, items } = input
  process.env.JWT_PRIVATE_KEY = key
  delete process.env.JWT_PUBLIC_KEY
  delete process.env.JWT_EXPIRES_TIME
  delete process.env.JWT_ALGORITHM
  const jwt = await import('@molecule/api-jwt')
  const { provider } = await import('@molecule/api-jwt-jsonwebtoken')
  jwt.setProvider(provider)
  assert.equal(jwt.JWT_ALGORITHM, 'RS256')
  assert.equal(jwt.JWT_EXPIRES_TIME, 604800)
  const results = []
  for (const { algorithm, token, claims } of items) {
    const verified = jwt.verify(token, { algorithms: [algorithm] })
    assert.equal(verified.exp - verified.iat, 604800)
    for (const [k, v] of Object.entries(claims)) assert.equal(verified[k], v)
    const signed = jwt.sign(claims, { algorithm })
    const expired = jwt.sign(claims, { algorithm, expiresIn: -10 })
    const early = jwt.sign(claims, { algorithm, notBefore: 3600 })
    const different = jwt.sign(claims, { algorithm: algorithm === 'RS256' ? 'RS512' : 'RS256' })
    for (const invalid of [expired, early, different])
      assert.throws(() => jwt.verify(invalid, { algorithms: [algorithm] }))
    results.push({ signed, expired, early, different })
  }
  console.log(JSON.stringify(results))
}
