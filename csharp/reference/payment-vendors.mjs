import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import {
  createHmac,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  sign as cryptoSign,
} from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bond, unbond } from '@molecule/api-bond'
import { isConfigNotConfiguredError } from '@molecule/api-payments'

for (const key of [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]) {
  delete process.env[key]
}

bond('logger', {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
})

bond('config', {
  get(key) {
    return process.env[key]
  },
  has(key) {
    return process.env[key] !== undefined
  },
  getAll() {
    return { ...process.env }
  },
})

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

const FUTURE_MS = 4070908800000 // 2099-01-01T00:00:00.000Z
const FUTURE_SEC = Math.floor(FUTURE_MS / 1000)
const FUTURE_ISO = '2099-01-01T00:00:00.000Z'
const PAST_MS = 1577836800000 // 2020-01-01T00:00:00.000Z
const PAST_SEC = Math.floor(PAST_MS / 1000)
const PAST_ISO = '2020-01-01T00:00:00.000Z'

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks).toString('utf8')
      const result = await handler(req, body)
      const status = result.status ?? 200
      res.writeHead(status, { 'Content-Type': 'application/json', ...(result.headers ?? {}) })
      if (status === 204 || result.body === undefined) {
        res.end('')
      } else {
        res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body))
      }
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => {
          server.closeAllConnections?.()
          return new Promise((r) => server.close(r))
        },
      })
    })
  })
}

function captureError(fn) {
  return Promise.resolve()
    .then(fn)
    .then(
      () => ({ threw: false }),
      (err) => ({
        threw: true,
        message: err?.message ?? String(err),
        isConfigError: isConfigNotConfiguredError(err),
        statusCode: err?.statusCode ?? null,
        errorKey: err?.errorKey ?? null,
      }),
    )
}

function pemToDerB64(pem) {
  const m = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/)
  return (m ? m[1] : pem.replace(/-----[A-Z ]+-----/g, '')).replace(/\s+/g, '')
}

function signEs256Jws(headerObj, payloadObj, privateKeyPem) {
  const h = Buffer.from(JSON.stringify(headerObj)).toString('base64url')
  const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url')
  const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`), {
    key: createPrivateKey(privateKeyPem),
    dsaEncoding: 'ieee-p1363',
  })
  return `${h}.${p}.${sig.toString('base64url')}`
}

function buildAppleTestPki() {
  const dir = mkdtempSync(join(tmpdir(), 'mol-apple-ref-pki-'))
  try {
    const ossl = (...args) => execFileSync('openssl', args, { stdio: 'pipe', cwd: dir })
    for (const name of ['root', 'untrusted', 'int', 'leaf', 'expired']) {
      ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`)
    }
    const reqRoot = (key, cn, out) =>
      ossl(
        'req',
        '-x509',
        '-new',
        '-key',
        `${key}.key`,
        '-sha256',
        '-days',
        '3650',
        '-subj',
        `/CN=${cn}/O=Test/C=US`,
        '-addext',
        'basicConstraints=critical,CA:TRUE',
        '-addext',
        'keyUsage=critical,keyCertSign',
        '-out',
        out,
      )
    reqRoot('root', 'Test Root CA', 'root.pem')
    reqRoot('untrusted', 'Untrusted Root CA', 'untrusted.pem')

    ossl(
      'req',
      '-new',
      '-key',
      'int.key',
      '-subj',
      '/CN=Test Intermediate/O=Test/C=US',
      '-out',
      'int.csr',
    )
    writeFileSync(
      join(dir, 'ca-ext.cnf'),
      'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n1.2.840.113635.100.6.2.1=ASN1:NULL\n',
    )
    ossl(
      'x509',
      '-req',
      '-in',
      'int.csr',
      '-CA',
      'root.pem',
      '-CAkey',
      'root.key',
      '-CAcreateserial',
      '-sha256',
      '-days',
      '3650',
      '-extfile',
      'ca-ext.cnf',
      '-out',
      'int.pem',
    )

    ossl(
      'req',
      '-new',
      '-key',
      'leaf.key',
      '-subj',
      '/CN=Test Leaf/O=Test/C=US',
      '-out',
      'leaf.csr',
    )
    writeFileSync(
      join(dir, 'leaf-ext.cnf'),
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n1.2.840.113635.100.6.11.1=ASN1:NULL\n',
    )
    ossl(
      'x509',
      '-req',
      '-in',
      'leaf.csr',
      '-CA',
      'int.pem',
      '-CAkey',
      'int.key',
      '-CAcreateserial',
      '-sha256',
      '-days',
      '3650',
      '-extfile',
      'leaf-ext.cnf',
      '-out',
      'leaf.pem',
    )

    ossl(
      'req',
      '-new',
      '-key',
      'expired.key',
      '-subj',
      '/CN=Expired Leaf/O=Test/C=US',
      '-out',
      'expired.csr',
    )
    writeFileSync(join(dir, 'index.txt'), '')
    writeFileSync(join(dir, 'serial'), '1000\n')
    writeFileSync(
      join(dir, 'ca.cnf'),
      [
        '[ca]',
        'default_ca = test_ca',
        '[test_ca]',
        'dir = .',
        'database = index.txt',
        'new_certs_dir = .',
        'serial = serial',
        'certificate = int.pem',
        'private_key = int.key',
        'default_md = sha256',
        'policy = policy_any',
        'x509_extensions = leaf_ext',
        '[policy_any]',
        'commonName = supplied',
        'organizationName = optional',
        'countryName = optional',
        '[leaf_ext]',
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature',
        '1.2.840.113635.100.6.11.1=ASN1:NULL',
        '',
      ].join('\n'),
    )
    ossl(
      'ca',
      '-batch',
      '-config',
      'ca.cnf',
      '-startdate',
      '20200101000000Z',
      '-enddate',
      '20210101000000Z',
      '-in',
      'expired.csr',
      '-out',
      'expired.pem',
    )

    return {
      rootDerB64: pemToDerB64(readFileSync(join(dir, 'root.pem'), 'utf8')),
      intDerB64: pemToDerB64(readFileSync(join(dir, 'int.pem'), 'utf8')),
      leafDerB64: pemToDerB64(readFileSync(join(dir, 'leaf.pem'), 'utf8')),
      leafKeyPem: readFileSync(join(dir, 'leaf.key'), 'utf8'),
      untrustedRootDerB64: pemToDerB64(readFileSync(join(dir, 'untrusted.pem'), 'utf8')),
      expiredLeafDerB64: pemToDerB64(readFileSync(join(dir, 'expired.pem'), 'utf8')),
      expiredLeafKeyPem: readFileSync(join(dir, 'expired.key'), 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (input.mode === 'apple') {
  delete process.env.APPLE_SHARED_SECRET
  delete process.env.APPLE_IAP_BUNDLE_ID
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS

  const apple = await import('@molecule/api-payments-apple')

  const missingSecretErr = await captureError(() =>
    apple.paymentProvider.verifyReceipt('rcpt', 'com.app.pro'),
  )

  const statuses = [21000, 21002, 21003, 21004, 21005, 21006, 21007, 21008, 21009, 21010, 99999]
  const statusDescriptions = Object.fromEntries(
    statuses.map((s) => [String(s), apple.describeAppleStatus(s)]),
  )

  const activeSub = {
    quantity: '1',
    product_id: 'com.app.pro',
    transaction_id: 'tx_2',
    original_transaction_id: 'orig_1',
    purchase_date_ms: String(PAST_MS),
    expires_date_ms: String(FUTURE_MS),
    is_trial_period: 'false',
  }
  const trialSub = {
    ...activeSub,
    product_id: 'com.app.trial',
    original_transaction_id: 'orig_trial',
    is_trial_period: 'true',
  }
  const canceledSub = {
    ...activeSub,
    original_transaction_id: 'orig_cancel',
    cancellation_date: '2026-01-01 00:00:00 Etc/GMT',
    cancellation_date_ms: String(PAST_MS + 1000),
  }
  const expiredSub = {
    ...activeSub,
    original_transaction_id: 'orig_exp',
    expires_date_ms: String(PAST_MS),
  }
  const receiptResp = {
    status: 0,
    environment: 'Production',
    receipt: { bundle_id: 'com.app.real', in_app: [expiredSub, activeSub] },
    latest_receipt_info: [expiredSub, activeSub],
    pending_renewal_info: [{ original_transaction_id: 'orig_1', auto_renew_status: '0' }],
  }

  const latestSub = apple.getLatestSubscription(receiptResp)
  const autoRenewFalse = apple.getAutoRenewStatus(receiptResp, 'orig_1')
  const normActiveWithRenewal = apple.normalizeSubscription(activeSub, receiptResp)
  const normActiveInferred = apple.normalizeSubscription(activeSub)
  const normTrial = apple.normalizeSubscription(trialSub)
  const normCanceled = apple.normalizeSubscription(canceledSub)
  const normExpired = apple.normalizeSubscription(expiredSub)

  process.env.APPLE_SHARED_SECRET = 'apple_secret_test'
  process.env.APPLE_IAP_BUNDLE_ID = 'com.app.real'

  const postedRequests = []
  bond('http-client', {
    async post(url, data) {
      postedRequests.push({ url, data })
      const r = data['receipt-data']
      if (r === 'rcpt_active') return { status: 200, data: receiptResp }
      if (r === 'rcpt_sandbox') {
        if (url.includes('sandbox.itunes.apple.com')) {
          return { status: 200, data: { ...receiptResp, environment: 'Sandbox' } }
        }
        return { status: 200, data: { status: 21007 } }
      }
      if (r === 'rcpt_wrong_bundle') {
        return { status: 200, data: { ...receiptResp, receipt: { bundle_id: 'com.evil.other' } } }
      }
      if (r === 'rcpt_21004') return { status: 200, data: { status: 21004 } }
      if (r === 'rcpt_canceled') {
        return {
          status: 200,
          data: {
            status: 0,
            environment: 'Production',
            receipt: { bundle_id: 'com.app.real' },
            latest_receipt_info: [canceledSub],
          },
        }
      }
      if (r === 'rcpt_expired') {
        return {
          status: 200,
          data: {
            status: 0,
            environment: 'Production',
            receipt: { bundle_id: 'com.app.real' },
            latest_receipt_info: [expiredSub],
          },
        }
      }
      return { status: 200, data: { status: 21002 } }
    },
  })

  const verifiedActive = await apple.paymentProvider.verifyReceipt('rcpt_active', 'com.app.pro')
  const verifiedWrongProduct = await apple.paymentProvider.verifyReceipt(
    'rcpt_active',
    'com.app.other',
  )
  const sandboxRawErr = await captureError(() => apple.verifyReceipt('rcpt_sandbox'))
  const verifiedSandboxBlocked = await apple.paymentProvider.verifyReceipt(
    'rcpt_sandbox',
    'com.app.pro',
  )
  process.env.APPLE_ALLOW_SANDBOX_RECEIPTS = 'true'
  const verifiedSandboxAllowed = await apple.paymentProvider.verifyReceipt(
    'rcpt_sandbox',
    'com.app.pro',
  )
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS

  const wrongBundleRawErr = await captureError(() => apple.verifyReceipt('rcpt_wrong_bundle'))
  const verifiedWrongBundle = await apple.paymentProvider.verifyReceipt(
    'rcpt_wrong_bundle',
    'com.app.pro',
  )
  const verified21004 = await apple.paymentProvider.verifyReceipt('rcpt_21004', 'com.app.pro')
  const verifiedCanceled = await apple.paymentProvider.verifyReceipt('rcpt_canceled', 'com.app.pro')

  const v1Renew = await apple.paymentProvider.parseNotification({
    notification_type: 'DID_RENEW',
    unified_receipt: { latest_receipt: 'rcpt_active' },
  })
  const v1Cancel = await apple.paymentProvider.parseNotification({
    notification_type: 'CANCEL',
    latest_receipt: 'rcpt_canceled',
  })
  const v1Test = await apple.paymentProvider.parseNotification({
    notification_type: 'TEST',
    latest_receipt: 'rcpt_active',
  })
  const v1RenewExpired = await apple.paymentProvider.parseNotification({
    notification_type: 'DID_RENEW',
    latest_receipt: 'rcpt_expired',
  })

  // V2 JWS cryptographic verification using runtime-generated P-256 test PKI
  const pki = buildAppleTestPki()
  const rootDer = Buffer.from(pki.rootDerB64, 'base64')
  const untrustedDer = Buffer.from(pki.untrustedRootDerB64, 'base64')
  const validChain = [pki.leafDerB64, pki.intDerB64, pki.rootDerB64]

  const sampleJws = signEs256Jws(
    { alg: 'ES256', x5c: validChain },
    { hello: 'apple', n: 42 },
    pki.leafKeyPem,
  )
  const jwsParts = sampleJws.split('.')
  const tamperedJws = `${jwsParts[0]}.${Buffer.from(JSON.stringify({ hello: 'tampered', n: 42 })).toString('base64url')}.${jwsParts[2]}`
  const wrongAlgJws = signEs256Jws(
    { alg: 'RS256', x5c: validChain },
    { hello: 'bad' },
    pki.leafKeyPem,
  )
  const expiredLeafJws = signEs256Jws(
    { alg: 'ES256', x5c: [pki.expiredLeafDerB64, pki.intDerB64, pki.rootDerB64] },
    { hello: 'expired' },
    pki.expiredLeafKeyPem,
  )

  const txJws = signEs256Jws(
    { alg: 'ES256', x5c: validChain },
    {
      originalTransactionId: 'v2_orig_1',
      transactionId: 'v2_tx_2',
      productId: 'com.app.pro',
      bundleId: 'com.app.real',
      environment: 'Production',
      expiresDate: FUTURE_MS,
    },
    pki.leafKeyPem,
  )
  const renewalJws = signEs256Jws(
    { alg: 'ES256', x5c: validChain },
    {
      originalTransactionId: 'v2_orig_1',
      environment: 'Production',
      autoRenewStatus: 0,
    },
    pki.leafKeyPem,
  )
  const v2RenewJws = signEs256Jws(
    { alg: 'ES256', x5c: validChain },
    {
      notificationType: 'DID_RENEW',
      data: {
        bundleId: 'com.app.real',
        environment: 'Production',
        signedTransactionInfo: txJws,
        signedRenewalInfo: renewalJws,
      },
    },
    pki.leafKeyPem,
  )
  const v2TestJws = signEs256Jws(
    { alg: 'ES256', x5c: validChain },
    { notificationType: 'TEST', data: { bundleId: 'com.app.real', environment: 'Production' } },
    pki.leafKeyPem,
  )
  const v2SandboxTxJws = signEs256Jws(
    { alg: 'ES256', x5c: validChain },
    {
      originalTransactionId: 'v2_sb_1',
      productId: 'com.app.pro',
      bundleId: 'com.app.real',
      environment: 'Sandbox',
      expiresDate: FUTURE_MS,
    },
    pki.leafKeyPem,
  )
  const v2SandboxJws = signEs256Jws(
    { alg: 'ES256', x5c: validChain },
    {
      notificationType: 'DID_RENEW',
      data: {
        bundleId: 'com.app.real',
        environment: 'Sandbox',
        signedTransactionInfo: v2SandboxTxJws,
      },
    },
    pki.leafKeyPem,
  )

  const decodedSample = apple.decodeAndVerifyJWS(sampleJws, rootDer)
  const tamperedErr = await captureError(() => apple.decodeAndVerifyJWS(tamperedJws, rootDer))
  const wrongAlgErr = await captureError(() => apple.decodeAndVerifyJWS(wrongAlgJws, rootDer))
  const expiredLeafErr = await captureError(() => apple.decodeAndVerifyJWS(expiredLeafJws, rootDer))
  const untrustedRootErr = await captureError(() =>
    apple.decodeAndVerifyJWS(sampleJws, untrustedDer),
  )

  const v2Renew = apple.parseV2Notification(v2RenewJws, rootDer)
  const v2Test = apple.parseV2Notification(v2TestJws, rootDer)
  const v2SandboxBlocked = apple.parseV2Notification(v2SandboxJws, rootDer)
  process.env.APPLE_ALLOW_SANDBOX_RECEIPTS = 'true'
  const v2SandboxAllowed = apple.parseV2Notification(v2SandboxJws, rootDer)
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS

  unbond('http-client')

  console.log(
    JSON.stringify({
      meta: {
        providerName: apple.paymentProvider.providerName,
        verifyFlow: apple.paymentProvider.verifyFlow,
        notificationFlow: apple.paymentProvider.notificationFlow,
        rootCaSha256: createHash('sha256').update(apple.APPLE_ROOT_CA_G3_DER).digest('hex'),
      },
      missingSecretErr,
      statusDescriptions,
      helpers: {
        latestTxId: latestSub?.transaction_id ?? null,
        autoRenewFalse,
        isActiveTrue: apple.isSubscriptionActive(activeSub),
        isActiveCanceled: apple.isSubscriptionActive(canceledSub),
        isActiveExpired: apple.isSubscriptionActive(expiredSub),
        normActiveWithRenewal,
        normActiveInferred,
        normTrial,
        normCanceled,
        normExpired,
      },
      verify: {
        verifiedActive,
        verifiedWrongProduct,
        sandboxRawErr,
        verifiedSandboxBlocked,
        verifiedSandboxAllowed,
        wrongBundleRawErr,
        verifiedWrongBundle,
        verified21004,
        verifiedCanceled,
        requestCount: postedRequests.length,
      },
      v1: { v1Renew, v1Cancel, v1Test, v1RenewExpired },
      v2: {
        rootDerB64: pki.rootDerB64,
        untrustedRootDerB64: pki.untrustedRootDerB64,
        sampleJws,
        tamperedJws,
        wrongAlgJws,
        expiredLeafJws,
        v2RenewJws,
        v2TestJws,
        v2SandboxJws,
        decodedSample,
        tamperedErr,
        wrongAlgErr,
        expiredLeafErr,
        untrustedRootErr,
        v2Renew,
        v2Test,
        v2SandboxBlocked,
        v2SandboxAllowed,
      },
    }),
  )
} else if (input.mode === 'google') {
  delete process.env.GOOGLE_API_SERVICE_KEY_OBJECT
  delete process.env.GOOGLE_PLAY_PACKAGE_NAME

  const google = await import('@molecule/api-payments-google')

  const missingKeyErr = await captureError(() =>
    google.paymentProvider.verifyPurchase('tok', 'pro_monthly'),
  )
  process.env.GOOGLE_API_SERVICE_KEY_OBJECT = '{not-json'
  const badKeyJsonErr = await captureError(() => google.verifySubscription('pro_monthly', 'tok'))

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const serviceKeyObj = {
    type: 'service_account',
    client_email: 'play-test@example.iam.gserviceaccount.com',
    private_key: privateKey,
    token_uri: 'https://oauth2.googleapis.com/token',
  }
  process.env.GOOGLE_API_SERVICE_KEY_OBJECT = JSON.stringify(serviceKeyObj)
  const missingPkgErr = await captureError(() =>
    google.paymentProvider.verifyPurchase('tok', 'pro_monthly'),
  )
  process.env.GOOGLE_PLAY_PACKAGE_NAME = 'com.example.app'

  const activeGoogleSub = {
    subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
    startTime: PAST_ISO,
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
    lineItems: [
      {
        productId: 'pro_monthly',
        expiryTime: FUTURE_ISO,
        latestSuccessfulOrderId: 'GPA.1111-2222-3333-44444',
        autoRenewingPlan: { autoRenewEnabled: true },
      },
    ],
  }
  const canceledPaidSub = {
    subscriptionState: 'SUBSCRIPTION_STATE_CANCELED',
    startTime: PAST_ISO,
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    canceledStateContext: { userInitiatedCancellation: { cancelTime: '2026-01-15T00:00:00.000Z' } },
    lineItems: [
      {
        productId: 'pro_monthly',
        expiryTime: FUTURE_ISO,
        latestSuccessfulOrderId: 'GPA.2222-3333-4444-55555',
        autoRenewingPlan: { autoRenewEnabled: false },
      },
    ],
  }
  const expiredGoogleSub = {
    subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED',
    startTime: PAST_ISO,
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    lineItems: [
      {
        productId: 'pro_monthly',
        expiryTime: PAST_ISO,
        latestSuccessfulOrderId: 'GPA.9999-0000-1111-22222',
        autoRenewingPlan: { autoRenewEnabled: false },
      },
    ],
  }
  const graceGoogleSub = {
    subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
    lineItems: [
      { productId: 'pro_monthly', expiryTime: FUTURE_ISO, latestSuccessfulOrderId: 'GPA.GRACE' },
    ],
  }

  let subAcknowledged = false
  let prodAcknowledged = false
  const { default: nock } = await import('nock')
  nock.disableNetConnect()
  try {
    nock('https://oauth2.googleapis.com')
      .post('/token')
      .times(10)
      .reply(200, { access_token: 'g_access_tok', token_type: 'Bearer', expires_in: 3600 })

    const api = nock('https://androidpublisher.googleapis.com')
    api
      .get(
        '/androidpublisher/v3/applications/com.example.app/purchases/subscriptionsv2/tokens/tok_active',
      )
      .times(5)
      .reply(200, activeGoogleSub)
    api
      .post(
        /^\/androidpublisher\/v3\/applications\/com\.example\.app\/purchases\/subscriptions\/pro_monthly\/tokens\/tok_active(%3A|:)acknowledge$/,
      )
      .reply(() => {
        subAcknowledged = true
        return [204, '']
      })
    api
      .get(
        '/androidpublisher/v3/applications/com.example.app/purchases/subscriptionsv2/tokens/tok_canceled',
      )
      .times(5)
      .reply(200, canceledPaidSub)
    api
      .get(
        '/androidpublisher/v3/applications/com.example.app/purchases/subscriptionsv2/tokens/tok_expired',
      )
      .times(5)
      .reply(200, expiredGoogleSub)
    api
      .get(
        '/androidpublisher/v3/applications/com.example.app/purchases/products/coins_100/tokens/tok_otp',
      )
      .reply(200, {
        orderId: 'GPA.OTP-1',
        purchaseState: 0,
        acknowledgementState: 0,
      })
    api
      .post(
        /^\/androidpublisher\/v3\/applications\/com\.example\.app\/purchases\/products\/coins_100\/tokens\/tok_otp(%3A|:)acknowledge$/,
      )
      .reply(() => {
        prodAcknowledged = true
        return [204, '']
      })

    const verifiedActive = await google.paymentProvider.verifyPurchase('tok_active', 'pro_monthly')
    const verifiedCanceled = await google.paymentProvider.verifyPurchase(
      'tok_canceled',
      'pro_monthly',
    )
    const verifiedExpired = await google.paymentProvider.verifyPurchase(
      'tok_expired',
      'pro_monthly',
    )
    const verifiedWrongProduct = await google.paymentProvider.verifyPurchase(
      'tok_active',
      'other_sku',
    )

    const rtdn = (obj) => ({
      message: { data: Buffer.from(JSON.stringify(obj)).toString('base64') },
    })

    const notifTest = await google.paymentProvider.parseNotification(
      rtdn({ packageName: 'com.example.app', testNotification: { version: '1.0' } }),
    )
    const notifWrongPkg = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.other.app',
        voidedPurchaseNotification: {
          purchaseToken: 't',
          orderId: 'GPA.X',
          productType: 1,
          refundType: 1,
        },
      }),
    )
    const notifBadFieldType = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.example.app',
        subscriptionNotification: {
          notificationType: 2,
          purchaseToken: 12345,
          subscriptionId: 'pro_monthly',
        },
      }),
    )
    const notifVoided = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.example.app',
        voidedPurchaseNotification: {
          purchaseToken: 'tok_v',
          orderId: 'GPA.VOID-1',
          productType: 1,
          refundType: 1,
        },
      }),
    )
    const notifOtp = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.example.app',
        oneTimeProductNotification: {
          version: '1.0',
          notificationType: 1,
          purchaseToken: 'tok_otp',
          sku: 'coins_100',
        },
      }),
    )
    const notifSubRenew = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.example.app',
        subscriptionNotification: {
          notificationType: 2,
          purchaseToken: 'tok_active',
          subscriptionId: 'pro_monthly',
        },
      }),
    )
    const notifSubCancel = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.example.app',
        subscriptionNotification: {
          notificationType: 3,
          purchaseToken: 'tok_canceled',
          subscriptionId: 'pro_monthly',
        },
      }),
    )
    const notifSubExpired = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.example.app',
        subscriptionNotification: {
          notificationType: 13,
          purchaseToken: 'tok_expired',
          subscriptionId: 'pro_monthly',
        },
      }),
    )
    const notifSubExpiredForged = await google.paymentProvider.parseNotification(
      rtdn({
        packageName: 'com.example.app',
        subscriptionNotification: {
          notificationType: 13,
          purchaseToken: 'tok_active',
          subscriptionId: 'pro_monthly',
        },
      }),
    )

    console.log(
      JSON.stringify({
        meta: {
          providerName: google.paymentProvider.providerName,
          verifyFlow: google.paymentProvider.verifyFlow,
          notificationFlow: google.paymentProvider.notificationFlow,
        },
        configErrors: { missingPkgErr, missingKeyErr, badKeyJsonErr },
        helpers: {
          isActiveTrue: google.isSubscriptionActive(activeGoogleSub),
          isActiveGrace: google.isSubscriptionActive(graceGoogleSub),
          isActiveCanceled: google.isSubscriptionActive(canceledPaidSub),
          normActive: google.normalizeSubscription(activeGoogleSub, 'pro_monthly'),
          normCanceled: google.normalizeSubscription(canceledPaidSub, 'pro_monthly'),
          normExpired: google.normalizeSubscription(expiredGoogleSub, 'pro_monthly'),
          normGrace: google.normalizeSubscription(graceGoogleSub, 'pro_monthly'),
        },
        verify: {
          verifiedActive,
          subAcknowledged,
          verifiedCanceled,
          verifiedExpired,
          verifiedWrongProduct,
        },
        notifications: {
          notifTest,
          notifWrongPkg,
          notifBadFieldType,
          notifVoided,
          notifOtp,
          prodAcknowledged,
          notifSubRenew,
          notifSubCancel,
          notifSubExpired,
          notifSubExpiredForged,
        },
      }),
    )
  } finally {
    nock.cleanAll()
    nock.enableNetConnect()
  }
} else if (input.mode === 'paypal') {
  delete process.env.PAYPAL_CLIENT_ID
  delete process.env.PAYPAL_CLIENT_SECRET
  delete process.env.PAYPAL_BASE_URL
  delete process.env.PAYPAL_WEBHOOK_ID

  const paypal = await import('@molecule/api-payments-paypal')

  const missingClientIdErr = await captureError(() =>
    paypal.paymentProvider.verifySubscription('I-MISS'),
  )
  const missingWebhookIdErr = await captureError(() =>
    paypal.verifyWebhookSignature({
      authAlgo: 'SHA256withRSA',
      certUrl: 'https://api.sandbox.paypal.com/cert',
      transmissionId: 'tid',
      transmissionSig: 'tsig',
      transmissionTime: '2026-01-01T00:00:00Z',
      webhookEvent: { event_type: 'BILLING.SUBSCRIPTION.ACTIVATED' },
    }),
  )

  const statuses = [
    'APPROVAL_PENDING',
    'APPROVED',
    'ACTIVE',
    'SUSPENDED',
    'CANCELLED',
    'EXPIRED',
    'OTHER',
  ]
  const normalizedStatuses = Object.fromEntries(
    statuses.map((s) => [s, paypal.normalizeSubscriptionStatus(s)]),
  )

  const sampleSub = {
    id: 'I-ACTIVE-1',
    plan_id: 'P-PRO-1',
    status: 'ACTIVE',
    status_update_time: PAST_ISO,
    custom_id: 'user-pp-1',
    subscriber: { payer_id: 'PAYER123' },
    billing_info: { next_billing_time: FUTURE_ISO },
  }
  const samplePlan = { id: 'P-PRO-1', product_id: 'PROD-PRO-1', name: 'Pro Plan', status: 'ACTIVE' }
  const sampleCancelled = {
    id: 'I-CANC-1',
    plan_id: 'P-PRO-1',
    status: 'CANCELLED',
    status_update_time: '2026-02-01T00:00:00.000Z',
  }

  let capturedCheckoutReq = null
  let capturedReviseReq = null
  let canceledId = null
  let capturedOrder = false
  let reviseWithApproveLink = true

  const srv = await startServer((req, body) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const p = body
      ? (() => {
          try {
            return JSON.parse(body)
          } catch {
            return body
          }
        })()
      : null
    if (u.pathname === '/v1/oauth2/token') {
      return { body: { access_token: 'pp_tok_1', token_type: 'Bearer', expires_in: 3600 } }
    }
    if (u.pathname === '/v1/catalogs/products' && req.method === 'POST') {
      return { body: { id: 'PROD-NEW-1' } }
    }
    if (u.pathname === '/v1/billing/plans' && req.method === 'POST') {
      return { body: { id: 'P-NEW-1' } }
    }
    if (u.pathname === '/v1/billing/plans/P-PRO-1' && req.method === 'GET') {
      return { body: samplePlan }
    }
    if (u.pathname === '/v1/billing/subscriptions' && req.method === 'POST') {
      capturedCheckoutReq = { body: p, requestId: req.headers['paypal-request-id'] }
      return {
        body: {
          id: 'I-NEW-1',
          links: [
            {
              rel: 'approve',
              href: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1',
            },
          ],
        },
      }
    }
    if (u.pathname === '/v1/billing/subscriptions/I-ACTIVE-1' && req.method === 'GET') {
      return { body: sampleSub }
    }
    if (u.pathname === '/v1/billing/subscriptions/I-PENDING-1' && req.method === 'GET') {
      return { body: { ...sampleSub, id: 'I-PENDING-1', status: 'APPROVAL_PENDING' } }
    }
    if (u.pathname === '/v1/billing/subscriptions/I-ACTIVE-1/revise' && req.method === 'POST') {
      capturedReviseReq = p
      return {
        body: reviseWithApproveLink
          ? {
              id: 'I-ACTIVE-1',
              status: 'ACTIVE',
              links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/revise-approve' }],
            }
          : {
              id: 'I-ACTIVE-1',
              status: 'ACTIVE',
              billing_info: { next_billing_time: FUTURE_ISO },
              links: [],
            },
      }
    }
    if (u.pathname === '/v1/billing/subscriptions/I-ACTIVE-1/cancel' && req.method === 'POST') {
      canceledId = 'I-ACTIVE-1'
      return { status: 204 }
    }
    if (u.pathname === '/v2/checkout/orders/ORD-APPROVED-1' && req.method === 'GET') {
      return {
        body: {
          id: 'ORD-APPROVED-1',
          status: 'APPROVED',
          payer: { payer_id: 'PAYER_ORD' },
          purchase_units: [{ reference_id: 'prod_once', custom_id: 'user-ord-1' }],
        },
      }
    }
    if (u.pathname === '/v2/checkout/orders/ORD-APPROVED-1/capture' && req.method === 'POST') {
      capturedOrder = true
      return {
        body: {
          id: 'ORD-APPROVED-1',
          status: 'COMPLETED',
          payer: { payer_id: 'PAYER_ORD' },
          purchase_units: [
            {
              reference_id: 'prod_once',
              custom_id: 'user-ord-1',
              payments: { captures: [{ id: 'CAP-1', status: 'COMPLETED' }] },
            },
          ],
        },
      }
    }
    if (u.pathname === '/v2/checkout/orders/ORD-CREATED-1' && req.method === 'GET') {
      return { body: { id: 'ORD-CREATED-1', status: 'CREATED' } }
    }
    if (u.pathname === '/v1/notifications/verify-webhook-signature' && req.method === 'POST') {
      const ok = p?.transmission_sig === 'good_sig' && p?.webhook_id === 'WH_PP_1'
      return { body: { verification_status: ok ? 'SUCCESS' : 'FAILURE' } }
    }
    return { status: 404, body: { name: 'RESOURCE_NOT_FOUND', message: 'Not found' } }
  })

  try {
    process.env.PAYPAL_BASE_URL = srv.url
    process.env.PAYPAL_CLIENT_ID = 'pp_cid'
    process.env.PAYPAL_CLIENT_SECRET = 'pp_csec'
    process.env.PAYPAL_WEBHOOK_ID = 'WH_PP_1'
    process.env.APP_ORIGIN = 'https://app.example.com'

    const createdProd = (await paypal.createProduct({ name: 'Pro Software', description: 'Suite' }))
      .id
    const createdPlan = (
      await paypal.createPlan({
        productId: createdProd,
        name: 'Pro Monthly',
        interval: 'MONTH',
        price: '19.99',
      })
    ).id

    const verifiedSub = await paypal.paymentProvider.verifySubscription('I-ACTIVE-1')
    const verifiedPending = await paypal.paymentProvider.verifySubscription('I-PENDING-1')
    const verifiedOrder = await paypal.paymentProvider.verifySubscription('ORD-APPROVED-1')
    const verifiedCreatedOrder = await paypal.paymentProvider.verifySubscription('ORD-CREATED-1')

    const updateNew = await paypal.paymentProvider.updateSubscription({
      userId: 'user-new-1',
      newProductId: 'P-PRO-1',
      quantity: 2,
    })

    bond('paymentRecords', {
      async findByUserId(userId, platform) {
        if (userId === 'user-existing-1' && platform === 'paypal') {
          return { data: { subscriptionId: 'I-ACTIVE-1', customerId: 'PAYER123' } }
        }
        return null
      },
    })
    reviseWithApproveLink = true
    const updateReviseApprove = await paypal.paymentProvider.updateSubscription({
      userId: 'user-existing-1',
      newProductId: 'P-TEAM-1',
    })
    reviseWithApproveLink = false
    const updateReviseDirect = await paypal.paymentProvider.updateSubscription({
      userId: 'user-existing-1',
      newProductId: 'P-TEAM-1',
    })
    const cancelResult = await paypal.paymentProvider.cancelSubscription({
      userId: 'user-existing-1',
    })
    unbond('paymentRecords')

    const makeHeaders = (sig) => ({
      'paypal-transmission-id': 'tid-1',
      'paypal-transmission-time': '2026-01-01T00:00:00Z',
      'paypal-transmission-sig': sig,
      'paypal-cert-url': 'https://api.sandbox.paypal.com/cert.pem',
      'paypal-auth-algo': 'SHA256withRSA',
    })
    const whActivated = await paypal.paymentProvider.handleWebhookEvent({
      rawBody: JSON.stringify({
        id: 'WH-1',
        event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
        resource: sampleSub,
      }),
      headers: makeHeaders('good_sig'),
    })
    const whSale = await paypal.paymentProvider.handleWebhookEvent({
      rawBody: JSON.stringify({
        id: 'WH-2',
        event_type: 'PAYMENT.SALE.COMPLETED',
        resource: { id: 'SALE-1', billing_agreement_id: 'I-ACTIVE-1' },
      }),
      headers: makeHeaders('good_sig'),
    })
    const whBadSig = await paypal.paymentProvider.handleWebhookEvent({
      rawBody: JSON.stringify({
        id: 'WH-3',
        event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
        resource: sampleSub,
      }),
      headers: makeHeaders('bad_sig'),
    })

    console.log(
      JSON.stringify({
        meta: {
          defaultBaseUrl: paypal.DEFAULT_BASE_URL,
          providerName: paypal.paymentProvider.providerName,
          verifyFlow: paypal.paymentProvider.verifyFlow,
          notificationFlow: paypal.paymentProvider.notificationFlow,
        },
        configErrors: { missingClientIdErr, missingWebhookIdErr },
        helpers: {
          normalizedStatuses,
          normActive: paypal.normalizeSubscription(sampleSub, samplePlan),
          normCancelled: paypal.normalizeSubscription(sampleCancelled),
        },
        api: {
          createdProd,
          createdPlan,
          verifiedSub,
          verifiedPending,
          verifiedOrder,
          capturedOrder,
          verifiedCreatedOrder,
          updateNew,
          checkoutBody: capturedCheckoutReq?.body ?? null,
          checkoutHasRequestId: Boolean(capturedCheckoutReq?.requestId),
          updateReviseApprove,
          updateReviseDirect,
          capturedReviseReq,
          cancelResult,
          canceledId,
        },
        webhooks: { whActivated, whSale, whBadSig },
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'revenuecat') {
  delete process.env.REVENUECAT_SECRET_API_KEY
  delete process.env.REVENUECAT_BASE_URL
  delete process.env.REVENUECAT_ALLOW_SANDBOX
  delete process.env.REVENUECAT_WEBHOOK_AUTHORIZATION
  delete process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET

  const rc = await import('@molecule/api-payments-revenuecat')

  const missingApiKeyErr = await captureError(() =>
    rc.paymentProvider.verifyReceipt('user_1', 'pro'),
  )
  const missingWebhookAuthErr = await captureError(() => rc.authenticateWebhook('{}', {}))

  const subActive = {
    expires_date: FUTURE_ISO,
    grace_period_expires_date: '2099-02-01T00:00:00.000Z',
    purchase_date: PAST_ISO,
    store: 'app_store',
    is_sandbox: false,
    period_type: 'normal',
    store_transaction_id: 2000000123456,
  }
  const subTrial = {
    expires_date: FUTURE_ISO,
    purchase_date: PAST_ISO,
    period_type: 'trial',
    store_transaction_id: 'GPA.TRIAL-1',
    is_sandbox: false,
  }
  const subPaused = {
    expires_date: FUTURE_ISO,
    auto_resume_date: FUTURE_ISO,
    store_transaction_id: 'GPA.PAUSE-1',
    is_sandbox: false,
  }
  const subPastDue = {
    expires_date: FUTURE_ISO,
    billing_issues_detected_at: PAST_ISO,
    store_transaction_id: 'GPA.PAST-1',
    is_sandbox: false,
  }
  const subRefunded = {
    expires_date: FUTURE_ISO,
    refunded_at: PAST_ISO,
    store_transaction_id: 'GPA.REF-1',
    is_sandbox: false,
  }
  const subExpired = {
    expires_date: PAST_ISO,
    unsubscribe_detected_at: PAST_ISO,
    store_transaction_id: 'GPA.EXP-1',
    is_sandbox: false,
  }
  const subSandbox = {
    expires_date: FUTURE_ISO,
    purchase_date: PAST_ISO,
    is_sandbox: true,
    store_transaction_id: 'SB-1',
  }

  const subscriber = {
    original_app_user_id: 'orig_user_1',
    entitlements: {
      pro: { product_identifier: 'com.app.pro.monthly' },
      lifetime: { product_identifier: 'com.app.lifetime' },
    },
    subscriptions: {
      'com.app.pro.monthly': subActive,
      'com.app.old.monthly': subExpired,
    },
    non_subscriptions: {
      'com.app.lifetime': [{ id: 'once_1' }],
    },
  }

  const secret = 'rc_hmac_secret'
  const rawPayload = JSON.stringify({
    event: {
      type: 'RENEWAL',
      environment: 'PRODUCTION',
      original_app_user_id: 'orig_user_1',
      app_user_id: 'alias_user_1',
      product_id: 'com.app.pro.monthly',
      entitlement_ids: ['pro'],
      expiration_at_ms: FUTURE_MS,
      period_type: 'NORMAL',
    },
  })
  const tsNowSec = Math.floor(Date.now() / 1000)
  const goodSig = createHmac('sha256', secret).update(`${tsNowSec}.${rawPayload}`).digest('hex')
  const goodHeader = `t=${tsNowSec},v1=${goodSig}`
  const staleTs = tsNowSec - 1000
  const staleSig = createHmac('sha256', secret).update(`${staleTs}.${rawPayload}`).digest('hex')

  process.env.REVENUECAT_WEBHOOK_AUTHORIZATION = 'Bearer rc_shared_auth'
  process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET = secret

  const authBothOk = rc.authenticateWebhook(rawPayload, {
    authorization: 'Bearer rc_shared_auth',
    [rc.REVENUECAT_SIGNATURE_HEADER]: goodHeader,
  })
  const authWrongAuth = rc.authenticateWebhook(rawPayload, {
    authorization: 'Bearer wrong',
    [rc.REVENUECAT_SIGNATURE_HEADER]: goodHeader,
  })
  const authWrongSig = rc.authenticateWebhook(rawPayload, {
    authorization: 'Bearer rc_shared_auth',
    [rc.REVENUECAT_SIGNATURE_HEADER]: `t=${tsNowSec},v1=deadbeef`,
  })

  const srv = await startServer((req) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/subscribers/user_active') {
      return { body: { subscriber } }
    }
    if (u.pathname === '/subscribers/user_sandbox') {
      return {
        body: {
          subscriber: {
            original_app_user_id: 'orig_sb',
            entitlements: { pro: { product_identifier: 'com.app.pro.monthly' } },
            subscriptions: { 'com.app.pro.monthly': subSandbox },
          },
        },
      }
    }
    if (u.pathname === '/subscribers/user_refunded') {
      return {
        body: {
          subscriber: {
            original_app_user_id: 'orig_ref',
            entitlements: { pro: { product_identifier: 'com.app.pro.monthly' } },
            subscriptions: { 'com.app.pro.monthly': subRefunded },
          },
        },
      }
    }
    return { status: 404, body: { code: 7259, message: 'Subscriber not found' } }
  })

  try {
    process.env.REVENUECAT_BASE_URL = srv.url
    process.env.REVENUECAT_SECRET_API_KEY = 'sk_rc_test'

    const verifiedActive = await rc.paymentProvider.verifyReceipt('user_active', 'pro')
    const verifiedSandbox = await rc.paymentProvider.verifyReceipt('user_sandbox', 'pro')
    const verifiedRefunded = await rc.paymentProvider.verifyReceipt('user_refunded', 'pro')

    const whValid = await rc.paymentProvider.handleWebhookEvent({
      rawBody: rawPayload,
      headers: {
        authorization: 'Bearer rc_shared_auth',
        [rc.REVENUECAT_SIGNATURE_HEADER]: goodHeader,
      },
    })
    const whBad = await rc.paymentProvider.handleWebhookEvent({
      rawBody: rawPayload,
      headers: {
        authorization: 'Bearer rc_shared_auth',
        [rc.REVENUECAT_SIGNATURE_HEADER]: `t=${tsNowSec},v1=00`,
      },
    })

    console.log(
      JSON.stringify({
        meta: {
          baseUrl: rc.REVENUECAT_API_BASE_URL,
          sigHeader: rc.REVENUECAT_SIGNATURE_HEADER,
          defaultTolerance: rc.DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
          providerName: rc.paymentProvider.providerName,
          verifyFlow: rc.paymentProvider.verifyFlow,
          notificationFlow: rc.paymentProvider.notificationFlow,
        },
        configErrors: { missingApiKeyErr, missingWebhookAuthErr },
        helpers: {
          effectiveExpiry: rc.getEffectiveExpiry(subActive),
          txIdNumber: rc.getStoreTransactionId(subActive),
          txIdString: rc.getStoreTransactionId(subTrial),
          findByEntitlement: rc.findSubscription(subscriber, 'pro')?.productId ?? null,
          findByProduct:
            rc.findSubscription(subscriber, 'com.app.pro.monthly')?.entitlementId ?? null,
          findOneTime: rc.findSubscription(subscriber, 'lifetime'),
          latestProductId: rc.getLatestSubscription(subscriber)?.productId ?? null,
          isActiveTrue: rc.isSubscriptionActive(subActive),
          isActiveRefunded: rc.isSubscriptionActive(subRefunded),
          isActiveExpired: rc.isSubscriptionActive(subExpired),
          willRenewActive: rc.willSubscriptionRenew(subActive),
          willRenewExpired: rc.willSubscriptionRenew(subExpired),
          statuses: {
            active: rc.normalizeSubscriptionStatus(subActive),
            trial: rc.normalizeSubscriptionStatus(subTrial),
            paused: rc.normalizeSubscriptionStatus(subPaused),
            pastDue: rc.normalizeSubscriptionStatus(subPastDue),
            refunded: rc.normalizeSubscriptionStatus(subRefunded),
            expired: rc.normalizeSubscriptionStatus(subExpired),
          },
          normActive: rc.normalizeSubscription('com.app.pro.monthly', subActive),
        },
        signatures: {
          parsed: rc.parseSignatureHeader(goodHeader),
          verifyValid: rc.verifyWebhookSignature(rawPayload, goodHeader, secret),
          verifyTampered: rc.verifyWebhookSignature(rawPayload + ' ', goodHeader, secret),
          verifyStale: rc.verifyWebhookSignature(rawPayload, `t=${staleTs},v1=${staleSig}`, secret),
          authBothOk,
          authWrongAuth,
          authWrongSig,
        },
        events: {
          mapCancelNormal: rc.mapEventType({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' }),
          mapCancelRefund: rc.mapEventType({
            type: 'CANCELLATION',
            cancel_reason: 'CUSTOMER_SUPPORT',
          }),
          mapRenewal: rc.mapEventType({ type: 'RENEWAL' }),
          statusCancelRefund: rc.mapEventStatus({
            type: 'CANCELLATION',
            cancel_reason: 'CUSTOMER_SUPPORT',
          }),
          statusTrial: rc.mapEventStatus({
            type: 'INITIAL_PURCHASE',
            period_type: 'TRIAL',
            expiration_at_ms: FUTURE_MS,
          }),
          parseTest: rc.parseWebhookEvent({ event: { type: 'TEST' } }),
          parseSandboxBlocked: rc.parseWebhookEvent({
            event: { type: 'RENEWAL', environment: 'SANDBOX' },
          }),
          parseTransfer: rc.parseWebhookEvent({
            event: { type: 'TRANSFER', environment: 'PRODUCTION' },
          }),
          parseCancelNormal: rc.parseWebhookEvent({
            event: {
              type: 'CANCELLATION',
              cancel_reason: 'UNSUBSCRIBE',
              environment: 'PRODUCTION',
              original_app_user_id: 'orig_user_1',
              product_id: 'com.app.pro.monthly',
              entitlement_ids: ['pro'],
              expiration_at_ms: FUTURE_MS,
            },
          }),
          parseCancelRefund: rc.parseWebhookEvent({
            event: {
              type: 'CANCELLATION',
              cancel_reason: 'CUSTOMER_SUPPORT',
              environment: 'PRODUCTION',
              original_app_user_id: 'orig_user_1',
              product_id: 'com.app.pro.monthly',
              entitlement_ids: ['pro'],
              expiration_at_ms: FUTURE_MS,
            },
          }),
        },
        api: { verifiedActive, verifiedSandbox, verifiedRefunded, whValid, whBad },
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'stripe') {
  delete process.env.STRIPE_SECRET_KEY
  delete process.env.STRIPE_WEBHOOK_SECRET
  delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET

  const stripeBond = await import('@molecule/api-payments-stripe')

  const missingSecretErr = await captureError(() =>
    stripeBond.paymentProvider.verifySubscription('sub_miss'),
  )
  const missingWhSecretErr = await captureError(() =>
    stripeBond.verifyWebhookSignature('{}', 't=1,v1=00'),
  )

  const statuses = [
    'active',
    'trialing',
    'past_due',
    'canceled',
    'unpaid',
    'incomplete',
    'incomplete_expired',
    'paused',
    'other',
  ]
  const normalizedStatuses = Object.fromEntries(
    statuses.map((s) => [s, stripeBond.normalizeSubscriptionStatus(s)]),
  )

  const subResSample = {
    id: 'sub_active_1',
    status: 'active',
    customer: 'cus_1',
    items: {
      data: [
        {
          id: 'si_1',
          quantity: 1,
          price: { id: 'price_pro', product: 'prod_pro' },
        },
      ],
    },
    current_period_start: PAST_SEC,
    current_period_end: FUTURE_SEC,
    cancel_at_period_end: false,
    canceled_at: null,
  }

  process.env.STRIPE_SECRET_KEY = 'sk_test_fixture'
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_fixture'
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect_fixture'
  process.env.APP_ORIGIN = 'https://app.example.com'

  const rawActiveSub = {
    id: 'sub_active_1',
    object: 'subscription',
    status: 'active',
    customer: 'cus_1',
    cancel_at_period_end: false,
    canceled_at: null,
    items: {
      data: [
        {
          id: 'si_1',
          quantity: 1,
          current_period_start: PAST_SEC,
          current_period_end: FUTURE_SEC,
          price: { id: 'price_pro', product: 'prod_pro' },
        },
      ],
    },
  }
  const rawPastDueSub = { ...rawActiveSub, id: 'sub_past_due', status: 'past_due' }

  const parseForm = (body) => {
    if (typeof body === 'string') return Object.fromEntries(new URLSearchParams(body).entries())
    if (body && typeof body === 'object') return body
    return {}
  }

  let checkoutSummary = null
  let upgradeSummary = null
  let payoutAccountHeader = null

  let piCalls = 0
  const srv = await startServer((req, body) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const p = u.pathname
    const m = req.method
    const f = parseForm(body)

    if (m === 'GET' && p === '/v1/subscriptions/sub_active_1') return { body: rawActiveSub }
    if (m === 'GET' && p === '/v1/checkout/sessions/cs_test_1') {
      return {
        body: {
          id: 'cs_test_1',
          url: 'https://checkout.stripe.com/c/cs_test_1',
          subscription: 'sub_active_1',
        },
      }
    }
    if (m === 'GET' && p === '/v1/subscriptions/sub_past_due') return { body: rawPastDueSub }
    if (m === 'POST' && p === '/v1/checkout/sessions') {
      checkoutSummary = {
        mode: f.mode ?? null,
        clientReferenceId: f.client_reference_id ?? null,
        metadataUserId: f['metadata[userId]'] ?? f.metadata?.userId ?? null,
        subMetadataUserId:
          f['subscription_data[metadata][userId]'] ?? f.subscription_data?.metadata?.userId ?? null,
        successUrl: f.success_url ?? null,
        cancelUrl: f.cancel_url ?? null,
        priceId: f['line_items[0][price]'] ?? f.line_items?.[0]?.price ?? null,
        quantity: String(f['line_items[0][quantity]'] ?? f.line_items?.[0]?.quantity ?? ''),
      }
      return { body: { id: 'cs_new_1', url: 'https://checkout.stripe.com/c/cs_new_1' } }
    }
    if (m === 'POST' && p === '/v1/subscriptions/sub_active_1') {
      if (f.proration_behavior) {
        upgradeSummary = {
          prorationBehavior: f.proration_behavior,
          paymentBehavior: f.payment_behavior ?? null,
          itemId: f['items[0][id]'] ?? f.items?.[0]?.id ?? null,
          priceId: f['items[0][price]'] ?? f.items?.[0]?.price ?? null,
          quantity: String(f['items[0][quantity]'] ?? f.items?.[0]?.quantity ?? ''),
        }
      }
      const cancelEnd = f.cancel_at_period_end === 'true' || f.cancel_at_period_end === true
      return { body: { ...rawActiveSub, cancel_at_period_end: Boolean(cancelEnd) } }
    }
    if (m === 'POST' && p === '/v1/billing_portal/sessions') {
      return { body: { id: 'bps_1', url: 'https://billing.stripe.com/p/bps_1' } }
    }
    if (m === 'POST' && p === '/v1/customers') return { body: { id: 'cus_auto_1' } }
    if (m === 'POST' && p === '/v1/setup_intents')
      return { body: { id: 'seti_1', client_secret: 'seti_1_secret_abc' } }
    if (m === 'GET' && p === '/v1/payment_methods/pm_card_1') {
      return {
        body: {
          id: 'pm_card_1',
          customer: 'cus_1',
          card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 },
        },
      }
    }
    if (m === 'POST' && p === '/v1/payment_methods/pm_card_1/detach')
      return { body: { id: 'pm_card_1' } }
    if (m === 'POST' && p === '/v1/invoiceitems') return { body: { id: 'ii_1', amount: 450 } }
    if (m === 'GET' && p === '/v1/customers/cus_ok') {
      return { body: { id: 'cus_ok', invoice_settings: { default_payment_method: 'pm_saved_1' } } }
    }
    if (m === 'POST' && p === '/v1/payment_intents') {
      piCalls++
      if (piCalls === 1) {
        return { body: { id: 'pi_ok_1', status: 'succeeded', amount_received: 1250 } }
      }
      return {
        status: 402,
        body: {
          error: {
            type: 'card_error',
            code: 'card_declined',
            decline_code: 'insufficient_funds',
            message: 'Your card has insufficient funds.',
            payment_intent: { id: 'pi_declined_1', status: 'requires_payment_method' },
          },
        },
      }
    }
    if (m === 'GET' && p === '/v1/customers/cus_empty')
      return { body: { id: 'cus_empty', invoice_settings: {} } }
    if (m === 'GET' && p === '/v1/payment_methods') return { body: { data: [] } }
    if (m === 'POST' && p === '/v1/accounts') return { body: { id: 'acct_1' } }
    if (m === 'POST' && p === '/v1/account_links') {
      return { body: { url: 'https://connect.stripe.com/setup/acct_1', expires_at: FUTURE_SEC } }
    }
    if (m === 'POST' && p === '/v1/transfers') {
      return {
        body: {
          id: 'tr_1',
          amount: 5000,
          currency: 'usd',
          destination: 'acct_1',
          transfer_group: 'ORDER_1',
        },
      }
    }
    if (m === 'POST' && p === '/v1/payouts') {
      const h = req.headers['stripe-account']
      payoutAccountHeader = Array.isArray(h) ? h[0] : (h ?? null)
      return {
        body: {
          id: 'po_1',
          amount: 4000,
          currency: 'usd',
          status: 'pending',
          arrival_date: FUTURE_SEC,
        },
      }
    }
    if (m === 'GET' && p === '/v1/accounts/acct_1') {
      return {
        body: {
          id: 'acct_1',
          type: 'express',
          charges_enabled: true,
          payouts_enabled: false,
          requirements: { currently_due: ['external_account'] },
        },
      }
    }
    return { status: 404, body: { error: { message: `Unhandled ${m} ${p}` } } }
  })

  try {
    const stripeClient = stripeBond.getClient()
    stripeClient._setApiField('host', '127.0.0.1')
    stripeClient._setApiField('port', Number(new URL(srv.url).port))
    stripeClient._setApiField('protocol', 'http')

    const verifiedDirect = await stripeBond.paymentProvider.verifySubscription('sub_active_1')
    const verifiedSession = await stripeBond.paymentProvider.verifySubscription('cs_test_1')
    const verifiedPastDue = await stripeBond.paymentProvider.verifySubscription('sub_past_due')

    const updateNewCheckout = await stripeBond.paymentProvider.updateSubscription({
      userId: 'user_new',
      newProductId: 'price_pro',
      quantity: 3,
    })

    bond('paymentRecords', {
      async findByUserId(userId, platform) {
        if (platform !== 'stripe') return null
        if (userId === 'user_active')
          return { data: { subscriptionId: 'sub_active_1', customerId: 'cus_1' } }
        if (userId === 'user_past_due')
          return { data: { subscriptionId: 'sub_past_due', customerId: 'cus_2' } }
        return null
      },
    })
    const updateUpgrade = await stripeBond.paymentProvider.updateSubscription({
      userId: 'user_active',
      newProductId: 'price_team',
      quantity: 2,
    })
    const updateRefusedPastDue = await stripeBond.paymentProvider.updateSubscription({
      userId: 'user_past_due',
      newProductId: 'price_team',
    })
    const canceledOk = await stripeBond.paymentProvider.cancelSubscription({
      userId: 'user_active',
    })
    const portalSession = await stripeBond.paymentProvider.createPortalSession({
      userId: 'user_active',
      returnUrl: 'https://app.example.com/billing',
    })
    unbond('paymentRecords')

    const setupIntent = await stripeBond.paymentProvider.createSetupIntent({
      metadata: { userId: 'user_new' },
      idempotencyKey: 'setup-key-1',
    })
    const paymentMethod = await stripeBond.paymentProvider.getPaymentMethod('pm_card_1')
    const detached = await stripeBond.paymentProvider.detachPaymentMethod('pm_card_1')
    const overage = await stripeBond.reportUsageOverage({
      customerId: 'cus_1',
      amountCents: 449.6,
      priceId: 'price_overage',
      idempotencyKey: 'ov-1',
      description: 'Extra tokens',
    })
    const chargeOk = await stripeBond.chargeOffSession({
      customerId: 'cus_ok',
      amountCents: 1250,
      idempotencyKey: 'chg-ok-1',
    })
    const chargeDeclined = await stripeBond.chargeOffSession({
      customerId: 'cus_ok',
      amountCents: 1250,
      paymentMethodId: 'pm_bad',
      idempotencyKey: 'chg-dec-1',
    })
    const chargeNoCard = await stripeBond.chargeOffSession({
      customerId: 'cus_empty',
      amountCents: 500,
      idempotencyKey: 'chg-empty-1',
    })

    // Webhook verification
    const nowSec = Math.floor(Date.now() / 1000)
    const signStripe = (payload, secret) =>
      `t=${nowSec},v1=${createHmac('sha256', secret).update(`${nowSec}.${payload}`).digest('hex')}`
    const whBody = JSON.stringify({
      id: 'evt_1',
      type: 'customer.subscription.updated',
      data: { object: rawActiveSub },
    })
    const whValid = await stripeBond.paymentProvider.handleWebhookEvent({
      rawBody: whBody,
      headers: { 'stripe-signature': signStripe(whBody, 'whsec_test_fixture') },
    })
    const whInvalid = await stripeBond.paymentProvider.handleWebhookEvent({
      rawBody: whBody,
      headers: { 'stripe-signature': `t=${nowSec},v1=0000` },
    })

    // Connect
    const connAcct = await stripeBond.createConnectedAccount({
      type: 'express',
      country: 'US',
      email: 'seller@example.com',
      businessProfile: { name: 'Seller Co', productDescription: 'Crafts' },
    })
    const connLink = await stripeBond.createAccountLink({
      accountId: 'acct_1',
      returnUrl: 'https://app.example.com/connect/return',
      refreshUrl: 'https://app.example.com/connect/refresh',
      type: 'account_onboarding',
    })
    const connTransfer = await stripeBond.createTransfer({
      amount: 5000,
      currency: 'usd',
      destination: 'acct_1',
      transferGroup: 'ORDER_1',
    })
    const connPayout = await stripeBond.createPayout({
      accountId: 'acct_1',
      amount: 4000,
      currency: 'usd',
      method: 'standard',
    })
    const connStatus = await stripeBond.getAccountStatus('acct_1')
    const connWhBody = JSON.stringify({
      id: 'evt_conn_1',
      type: 'account.updated',
      data: { object: { id: 'acct_1', charges_enabled: true } },
    })
    const connWebhook = stripeBond.processConnectWebhook(
      {
        'stripe-signature': signStripe(connWhBody, 'whsec_connect_fixture'),
        'stripe-account': 'acct_1',
      },
      connWhBody,
    )

    console.log(
      JSON.stringify({
        meta: {
          providerName: stripeBond.paymentProvider.providerName,
          verifyFlow: stripeBond.paymentProvider.verifyFlow,
          notificationFlow: stripeBond.paymentProvider.notificationFlow,
        },
        configErrors: { missingSecretErr, missingWhSecretErr },
        helpers: {
          normalizedStatuses,
          normSub: stripeBond.normalizeSubscription(subResSample),
        },
        api: {
          verifiedDirect,
          verifiedSession,
          verifiedPastDue,
          updateNewCheckout,
          checkoutSummary,
          updateUpgrade,
          upgradeSummary,
          updateRefusedPastDue,
          canceledOk,
          portalSession,
          setupIntent,
          paymentMethod,
          detached,
          overage,
          chargeOk,
          chargeDeclined,
          chargeNoCard,
        },
        webhooks: { whValid, whInvalid },
        connect: {
          connAcct,
          connLink,
          connTransfer,
          connPayout,
          payoutAccountHeader,
          connStatus,
          connWebhook,
        },
      }),
    )
  } finally {
    await srv.close()
  }
}
