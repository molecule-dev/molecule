import crypto from 'node:crypto'
import { createServer } from 'node:http'
import { provider as jwtProvider } from '@molecule/api-jwt-jsonwebtoken'
import { isUrlEncoded, isMultipartBody } from '@molecule/api-middleware-body-parser-express'
import {
  convertPlaceholders as sqlitePlaceholders,
  translateDdlToSqlite,
  coerceSqliteParam,
  normalizeSqliteRows,
} from '@molecule/api-database-sqlite'
import {
  MIGRATION_LEDGER as mysqlLedger,
  sqlCapabilities as mysqlCapabilities,
} from '@molecule/api-database-mysql'
import {
  MIGRATION_LEDGER as pgLedger,
  deriveSsl,
  isLocalUrl,
  sqlCapabilities as pgCapabilities,
} from '@molecule/api-database-postgresql'
import { bucketProtectionMeets, configFromEnv } from '@molecule/api-uploads-s3'
import { createProvider as createMixpanel } from '@molecule/api-analytics-mixpanel'
import { createProvider as createPostHog } from '@molecule/api-analytics-posthog'
import { createDopplerProvider } from '@molecule/api-secrets-doppler'

const cmd = process.argv[2]

if (cmd === 'jwt-vectors') {
  const rsa = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const ec = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const secret = 'molecule-fixture-' + '0'.repeat(16)
  const payload = { sub: 'u-42', role: 'admin', scope: 'read' }
  const hs256 = jwtProvider.sign(
    payload,
    { algorithm: 'HS256', expiresIn: '1h', issuer: 'mol' },
    secret,
  )
  const rs256 = jwtProvider.sign(
    payload,
    { algorithm: 'RS256', expiresIn: '1h', issuer: 'mol' },
    rsa.privateKey,
  )
  const ps256 = jwtProvider.sign(
    payload,
    { algorithm: 'PS256', expiresIn: '1h', issuer: 'mol' },
    rsa.privateKey,
  )
  const es256 = jwtProvider.sign(
    payload,
    { algorithm: 'ES256', expiresIn: '1h', issuer: 'mol' },
    ec.privateKey,
  )
  console.log(
    JSON.stringify({
      secret,
      rsaPrivate: rsa.privateKey,
      rsaPublic: rsa.publicKey,
      ecPrivate: ec.privateKey,
      ecPublic: ec.publicKey,
      hs256,
      rs256,
      ps256,
      es256,
    }),
  )
} else if (cmd === 'jwt-verify') {
  const input = JSON.parse(process.argv[3])
  const verified = jwtProvider.verify(input.token, input.options, input.key)
  const decoded = jwtProvider.decode(input.token, { complete: true })
  console.log(JSON.stringify({ verified, decoded }))
} else if (cmd === 'body-parser') {
  console.log(
    JSON.stringify({
      urlEncodedTrue: isUrlEncoded('application/x-www-form-urlencoded; charset=UTF-8'),
      urlEncodedFalse: isUrlEncoded('application/json'),
      multipartTrue: isMultipartBody('multipart/form-data; boundary=abc'),
      multipartFalse: isMultipartBody('application/json'),
    }),
  )
} else if (cmd === 'sql-dialect') {
  const sampleDdl = `
    CREATE TABLE IF NOT EXISTS "items" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "data" JSONB DEFAULT '{}'::jsonb,
      "created_at" TIMESTAMPTZ DEFAULT now(),
      "updated_at" TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "idx_items_data" ON "items" USING gin ("data");
    ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "note" TEXT;
  `
  const sqlitePh = sqlitePlaceholders('SELECT * FROM t WHERE b = $2 AND a = $1 AND c = $2', [
    'A',
    'B',
  ])
  const normalized = normalizeSqliteRows(
    [{ active: 1, meta: '{"k":2}' }],
    [
      { name: 'active', type: 'BOOLEAN' },
      { name: 'meta', type: 'JSONB' },
    ],
  )
  console.log(
    JSON.stringify({
      sqliteLedger: '_molecule_migrations',
      pgLedger,
      mysqlLedger,
      sqlitePh,
      mysqlUniquePartialSupport: mysqlCapabilities['unique-partial-index']?.support,
      pgLocalTrue: isLocalUrl('postgres://localhost:5432/app'),
      pgLocalFalse: isLocalUrl('postgres://db.prod.example.com:5432/app'),
      pgRemoteSsl: deriveSsl('postgres://db.prod.example.com:5432/app'),
      pgLocalSsl: deriveSsl('postgres://localhost:5432/app'),
      sqliteDdl: translateDdlToSqlite(sampleDdl),
      coercedBool: coerceSqliteParam(true),
      coercedObj: coerceSqliteParam({ a: 1 }),
      normalized,
    }),
  )
} else if (cmd === 's3-contract') {
  const cases = [
    bucketProtectionMeets(
      {
        versioning: 'Enabled',
        objectLock: { enabled: true, mode: 'COMPLIANCE', days: 30 },
        checkedAt: '2026-01-01T00:00:00Z',
      },
      { mode: 'GOVERNANCE', minDays: 30 },
    ),
    bucketProtectionMeets(
      {
        versioning: 'Suspended',
        objectLock: { enabled: false },
        checkedAt: '2026-01-01T00:00:00Z',
      },
      { mode: 'COMPLIANCE', minDays: 90 },
    ),
    bucketProtectionMeets(
      {
        versioning: 'Enabled',
        objectLock: { enabled: true, mode: 'GOVERNANCE', days: 10 },
        checkedAt: '2026-01-01T00:00:00Z',
      },
      { mode: 'COMPLIANCE', minDays: 30 },
    ),
    bucketProtectionMeets(
      {
        versioning: 'Enabled',
        objectLock: { enabled: true, mode: 'COMPLIANCE', years: 1 },
        checkedAt: '2026-01-01T00:00:00Z',
      },
      { mode: 'COMPLIANCE', minDays: 365 },
    ),
  ]
  process.env.BUCKET_NAME = 'tigris-bucket'
  process.env.AWS_ENDPOINT_URL_S3 = 'https://fly.storage.tigris.dev'
  process.env.AWS_REGION = 'auto'
  process.env.AWS_S3_FORCE_PATH_STYLE = 'true'
  delete process.env.AWS_S3_BUCKET
  delete process.env.AWS_S3_ENDPOINT
  delete process.env.AWS_S3_REGION
  const envCfg = configFromEnv()
  console.log(JSON.stringify({ cases, envCfg }))
} else if (cmd === 'analytics-doppler') {
  // Verify Mixpanel & PostHog missing-credential graceful no-op and Doppler missing-token behavior
  delete process.env.MIXPANEL_TOKEN
  delete process.env.POSTHOG_API_KEY
  delete process.env.DOPPLER_TOKEN
  const mp = createMixpanel({ token: '' })
  await mp.track({ name: 'noop_event', userId: 'u1' })
  await mp.identify({ userId: 'u1', email: 'a@b.c' })
  await mp.page({ name: 'Home', url: 'https://example.com' })
  await mp.group('g1', { plan: 'pro' })
  await mp.flush()

  const ph = createPostHog({ apiKey: '' })
  await ph.track({ name: 'noop_event', userId: 'u1' })
  await ph.flush()

  process.env.FALLBACK_KEY = 'from-env'
  const dopplerFallback = createDopplerProvider({ token: '', fallbackToEnv: true })
  const fallbackVal = await dopplerFallback.get('FALLBACK_KEY')
  const dopplerStrict = createDopplerProvider({ token: '', fallbackToEnv: false })
  let strictThrew = false
  try {
    await dopplerStrict.get('FALLBACK_KEY')
  } catch {
    strictThrew = true
  }
  const dopplerAvail = await dopplerFallback.isAvailable()

  // Verify live Mixpanel HTTP payload against local server
  const received = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      received.push({ url: req.url, method: req.method })
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('1')
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const mpLive = createMixpanel({ token: 'tok-1', host: `127.0.0.1:${port}`, protocol: 'http' })
  await mpLive.track({ name: 'signup', userId: 'u-1', properties: { plan: 'pro' } })
  server.close()

  console.log(
    JSON.stringify({
      fallbackVal,
      strictThrew,
      dopplerAvail,
      mixpanelHits: received.length,
    }),
  )
}
