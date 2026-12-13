import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { PassThrough } from 'node:stream'

const bondCore = await import('@molecule/api-bond')
const silentLog = () => {}
bondCore.bond('logger', {
  trace: silentLog,
  debug: silentLog,
  info: silentLog,
  warn: silentLog,
  error: silentLog,
})
bondCore.bond('config', {
  get: (key, fallback) => (process.env[key] !== undefined ? process.env[key] : fallback),
  has: (key) => process.env[key] !== undefined,
  getRequired: (key) => process.env[key],
})

const origFetch = globalThis.fetch
const origHttpsRequest = https.request

let httpsHandler = () => ({ status: 200, body: {} })
let fetchHandler = async () => new Response('{}', { status: 200 })

https.request = (arg1, arg2, arg3) => {
  let opts
  let cb
  if (typeof arg1 === 'string' || arg1 instanceof URL) {
    const u = new URL(arg1)
    const base = { hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers: {} }
    if (typeof arg2 === 'function') {
      opts = base
      cb = arg2
    } else {
      opts = { ...base, ...arg2 }
      cb = arg3
    }
  } else {
    opts = arg1
    cb = arg2
  }
  const chunks = []
  const req = new EventEmitter()
  req.write = (c) => chunks.push(Buffer.from(c))
  req.setTimeout = () => req
  req.destroy = () => {}
  req.abort = () => {}
  req.end = (c) => {
    if (c) chunks.push(Buffer.from(c))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const reply = httpsHandler({
      host: opts.hostname || opts.host,
      path: opts.path,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: rawBody,
    })
    const res = new PassThrough()
    res.statusCode = reply.status ?? 200
    res.statusMessage = reply.statusText ?? 'OK'
    res.headers = { 'content-type': 'application/json', ...(reply.headers || {}) }
    res.rawHeaders = Object.entries(res.headers).flatMap(([k, v]) => [k, String(v)])
    queueMicrotask(() => {
      if (typeof cb === 'function') cb(res)
      req.emit('response', res)
      const out = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
      res.end(Buffer.from(out))
    })
  }
  queueMicrotask(() => req.emit('socket', Object.assign(new EventEmitter(), { connecting: false })))
  return req
}

globalThis.fetch = async (url, init) => fetchHandler(String(url), init || {})

// Minimal DER X.509 v3 P-256 certificate builder so both Node and Ruby verify the same real chain.
const derLen = (n) => {
  if (n < 0x80) return Buffer.from([n])
  const bytes = []
  let v = n
  while (v > 0) {
    bytes.unshift(v & 0xff)
    v >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}
const derInt = (n) => {
  const b = Buffer.from(n.toString(16).padStart(2, '0'), 'hex')
  return der(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b)
}
const derOid = (hex) => der(0x06, Buffer.from(hex, 'hex'))
const derOctet = (buf) => der(0x04, buf)
const derBitStr = (buf) => der(0x03, Buffer.concat([Buffer.from([0]), buf]))
const derName = (cn) =>
  der(0x30, der(0x31, der(0x30, derOid('550403'), der(0x0c, Buffer.from(cn, 'utf8')))))
const derUtc = (str) => der(0x17, Buffer.from(str, 'ascii'))
const ecAlgId = der(0x30, derOid('2a8648ce3d040302')) // ecdsa-with-SHA256

function makeCert({ serial, subjectCN, issuerCN, pubKey, signerKey, isCa, purposeOid }) {
  const spki = pubKey.export({ format: 'der', type: 'spki' })
  const bc = der(
    0x30,
    derOid('551d13'),
    derOctet(der(0x30, ...(isCa ? [der(0x01, Buffer.from([0xff]))] : []))),
  )
  const kuByte = isCa ? 0x04 : 0x80
  const ku = der(0x30, derOid('551d0f'), derOctet(der(0x03, Buffer.from([0x00, kuByte]))))
  const exts = [bc, ku]
  if (purposeOid) exts.push(der(0x30, derOid(purposeOid), derOctet(der(0x05))))
  const tbs = der(
    0x30,
    der(0xa0, derInt(2)),
    derInt(serial),
    ecAlgId,
    derName(issuerCN),
    der(0x30, derUtc('240101000000Z'), derUtc('350101000000Z')),
    derName(subjectCN),
    spki,
    der(0xa3, der(0x30, ...exts)),
  )
  const sig = crypto.sign('sha256', tbs, signerKey)
  return der(0x30, tbs, ecAlgId, derBitStr(sig))
}

function signEs256Jws(payload, leafKey, x5cDer, alg = 'ES256') {
  const h = Buffer.from(
    JSON.stringify({ alg, x5c: x5cDer.map((c) => c.toString('base64')) }),
  ).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), {
    key: leafKey,
    dsaEncoding: 'ieee-p1363',
  })
  return `${h}.${p}.${sig.toString('base64url')}`
}

const errShape = (e) => ({
  message: e.message,
  ...(e.errorKey ? { errorKey: e.errorKey } : {}),
  ...(e.statusCode !== undefined ? { statusCode: e.statusCode } : {}),
  ...(e.status !== undefined ? { status: e.status } : {}),
  ...(e.code !== undefined ? { code: e.code } : {}),
  ...(e.paypalName !== undefined ? { paypalName: e.paypalName } : {}),
  ...(e.debugId !== undefined ? { debugId: e.debugId } : {}),
})

const futureMs = Date.now() + 30 * 86400 * 1000
const pastMs = Date.now() - 86400 * 1000
const futureSec = Math.floor(futureMs / 1000)
const pastSec = Math.floor(pastMs / 1000)

const out = {}

// 1. @molecule/api-payments-apple
{
  const apple = await import('@molecule/api-payments-apple')
  const rootKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const interKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const leafKp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const rootDer = makeCert({
    serial: 1,
    subjectCN: 'Test Apple Root',
    issuerCN: 'Test Apple Root',
    pubKey: rootKp.publicKey,
    signerKey: rootKp.privateKey,
    isCa: true,
  })
  const interDer = makeCert({
    serial: 2,
    subjectCN: 'Test Apple Inter',
    issuerCN: 'Test Apple Root',
    pubKey: interKp.publicKey,
    signerKey: rootKp.privateKey,
    isCa: true,
    purposeOid: '2a864886f76364060201',
  })
  const leafDer = makeCert({
    serial: 3,
    subjectCN: 'Test Apple Leaf',
    issuerCN: 'Test Apple Inter',
    pubKey: leafKp.publicKey,
    signerKey: interKp.privateKey,
    isCa: false,
    purposeOid: '2a864886f76364060b01',
  })
  const x5c = [leafDer, interDer, rootDer]

  const statuses = [21000, 21002, 21003, 21004, 21005, 21006, 21007, 21008, 21009, 21010, 99999]
  const descriptions = statuses.map((s) => [s, apple.describeAppleStatus(s)])

  delete process.env.APPLE_SHARED_SECRET
  let missingErr
  try {
    await apple.paymentProvider.verifyReceipt('rcpt', 'pro')
  } catch (e) {
    missingErr = errShape(e)
  }

  process.env.APPLE_SHARED_SECRET = 'apple_secret'
  process.env.APPLE_IAP_BUNDLE_ID = 'com.example.ios'
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS

  const activeSub = {
    quantity: '1',
    product_id: 'com.example.pro',
    transaction_id: 'tx_2',
    original_transaction_id: 'orig_1',
    purchase_date: '2026-01-01',
    purchase_date_ms: String(pastMs),
    purchase_date_pst: '2026-01-01',
    original_purchase_date: '2026-01-01',
    original_purchase_date_ms: String(pastMs),
    original_purchase_date_pst: '2026-01-01',
    expires_date_ms: String(futureMs),
    is_trial_period: 'false',
  }
  const canceledSub = {
    ...activeSub,
    cancellation_date: '2026-02-01',
    cancellation_date_ms: String(pastMs),
  }
  const trialSub = { ...activeSub, is_trial_period: 'true' }
  const expiredSub = { ...activeSub, expires_date_ms: String(pastMs) }

  const appleCalls = []
  let appleQueue = []
  fetchHandler = async (url, init) => {
    appleCalls.push({ url, method: init.method, body: JSON.parse(init.body) })
    const next = appleQueue.shift() ?? { status: 0 }
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const okResp = {
    status: 0,
    environment: 'Production',
    receipt: { bundle_id: 'com.example.ios', application_version: '1.0' },
    latest_receipt_info: [expiredSub, activeSub],
    pending_renewal_info: [
      {
        original_transaction_id: 'orig_1',
        product_id: 'com.example.pro',
        auto_renew_product_id: 'com.example.pro',
        auto_renew_status: '0',
      },
    ],
  }
  appleQueue = [okResp]
  const verifiedOk = await apple.paymentProvider.verifyReceipt('rcpt_ok', 'com.example.pro')

  appleQueue = [{ ...okResp, latest_receipt_info: [canceledSub] }]
  const verifiedRefunded = await apple.paymentProvider.verifyReceipt('rcpt_ref', 'com.example.pro')

  appleQueue = [okResp]
  const verifiedMismatch = await apple.paymentProvider.verifyReceipt('rcpt_mis', 'other.prod')

  appleQueue = [{ status: 21007 }]
  let sandboxRawErr
  try {
    await apple.verifyReceipt('rcpt_sb')
  } catch (e) {
    sandboxRawErr = errShape(e)
  }

  process.env.APPLE_ALLOW_SANDBOX_RECEIPTS = 'true'
  appleQueue = [{ status: 21007 }, { ...okResp, environment: 'Sandbox' }]
  const verifiedSandbox = await apple.paymentProvider.verifyReceipt('rcpt_sb_ok', 'com.example.pro')
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS

  appleQueue = [{ ...okResp, receipt: { bundle_id: 'com.other.app', application_version: '1.0' } }]
  let bundleErr
  try {
    await apple.verifyReceipt('rcpt_bad_bundle')
  } catch (e) {
    bundleErr = errShape(e)
  }

  const normalized = [
    apple.normalizeSubscription(activeSub, okResp),
    apple.normalizeSubscription(trialSub),
    apple.normalizeSubscription(canceledSub),
    apple.normalizeSubscription(expiredSub),
  ]

  appleQueue = [okResp]
  const v1Renew = await apple.paymentProvider.parseNotification({
    notification_type: 'DID_RENEW',
    unified_receipt: { latest_receipt: 'rcpt_v1' },
  })
  const v1Test = await apple.paymentProvider.parseNotification({ notification_type: 'TEST' })

  const txJws = signEs256Jws(
    {
      originalTransactionId: 'orig_v2',
      productId: 'com.example.pro',
      expiresDate: futureMs,
      bundleId: 'com.example.ios',
      environment: 'Production',
    },
    leafKp.privateKey,
    x5c,
  )
  const renJws = signEs256Jws(
    { originalTransactionId: 'orig_v2', environment: 'Production', autoRenewStatus: 1 },
    leafKp.privateKey,
    x5c,
  )
  const v2Payload = signEs256Jws(
    {
      notificationType: 'SUBSCRIBED',
      data: {
        bundleId: 'com.example.ios',
        environment: 'Production',
        signedTransactionInfo: txJws,
        signedRenewalInfo: renJws,
      },
    },
    leafKp.privateKey,
    x5c,
  )
  const v2TestPayload = signEs256Jws({ notificationType: 'TEST' }, leafKp.privateKey, x5c)
  const v2BadAlg = signEs256Jws({ notificationType: 'SUBSCRIBED' }, leafKp.privateKey, x5c, 'RS256')
  const v2Tampered = `${v2Payload.slice(0, -4)}AAAA`

  const v2Ok = apple.parseV2Notification(v2Payload, rootDer)
  const v2Test = apple.parseV2Notification(v2TestPayload, rootDer)
  let badAlgErr
  try {
    apple.decodeAndVerifyJWS(v2BadAlg, rootDer)
  } catch (e) {
    badAlgErr = e.message
  }
  let tamperedErr
  try {
    apple.decodeAndVerifyJWS(v2Tampered, rootDer)
  } catch (e) {
    tamperedErr = e.message
  }

  out.apple = {
    futureMs,
    pastMs,
    rootDerB64: rootDer.toString('base64'),
    descriptions,
    missingErr,
    appleCalls,
    okResp,
    activeSub,
    canceledSub,
    trialSub,
    expiredSub,
    verifiedOk,
    verifiedRefunded,
    verifiedMismatch,
    sandboxRawErr,
    verifiedSandbox,
    bundleErr,
    normalized,
    v1Renew,
    v1Test,
    v2Payload,
    v2TestPayload,
    v2BadAlg,
    v2Tampered,
    v2Ok,
    v2Test,
    badAlgErr,
    tamperedErr,
  }
}

// 2. @molecule/api-payments-google
{
  const google = await import('@molecule/api-payments-google')
  const { privateKey: rsaKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const serviceKeyJson = JSON.stringify({
    client_email: 'play@test.iam.gserviceaccount.com',
    private_key: rsaKey,
  })

  delete process.env.GOOGLE_API_SERVICE_KEY_OBJECT
  delete process.env.GOOGLE_PLAY_PACKAGE_NAME
  let missingKeyErr
  try {
    await google.paymentProvider.verifyPurchase('tok', 'pro')
  } catch (e) {
    missingKeyErr = errShape(e)
  }

  process.env.GOOGLE_API_SERVICE_KEY_OBJECT = '{bad'
  let badJsonErr
  try {
    await google.verifySubscription('pro', 'tok')
  } catch (e) {
    badJsonErr = errShape(e)
  }

  process.env.GOOGLE_API_SERVICE_KEY_OBJECT = serviceKeyJson
  let missingPkgErr
  try {
    await google.paymentProvider.verifyPurchase('tok', 'pro')
  } catch (e) {
    missingPkgErr = errShape(e)
  }

  process.env.GOOGLE_PLAY_PACKAGE_NAME = 'com.example.android'
  const googleCalls = []
  let googleQueue = []
  httpsHandler = (req) => {
    if (req.host === 'oauth2.googleapis.com') {
      return { status: 200, body: { access_token: 'g_tok', expires_in: 3600 } }
    }
    googleCalls.push({ method: req.method, path: req.path })
    return googleQueue.shift() ?? { status: 200, body: {} }
  }

  const futureIso = new Date(futureMs).toISOString()
  const pastIso = new Date(pastMs).toISOString()
  const activeGoogleSub = {
    subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
    startTime: pastIso,
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
    lineItems: [
      {
        productId: 'pro_monthly',
        expiryTime: futureIso,
        latestSuccessfulOrderId: 'GPA.1234',
        autoRenewingPlan: { autoRenewEnabled: true },
      },
    ],
  }
  const onHoldSub = { ...activeGoogleSub, subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD' }
  const expiredGoogleSub = {
    ...activeGoogleSub,
    subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED',
    lineItems: [{ ...activeGoogleSub.lineItems[0], expiryTime: pastIso }],
  }

  googleQueue = [{ body: activeGoogleSub }, { body: {} }]
  const verifiedPurchase = await google.paymentProvider.verifyPurchase('ptok_1', 'pro_monthly')

  googleQueue = [{ body: onHoldSub }]
  const verifiedOnHold = await google.paymentProvider.verifyPurchase('ptok_2', 'pro_monthly')

  const normalizedStates = [
    'SUBSCRIPTION_STATE_PENDING',
    'SUBSCRIPTION_STATE_ACTIVE',
    'SUBSCRIPTION_STATE_PAUSED',
    'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
    'SUBSCRIPTION_STATE_ON_HOLD',
    'SUBSCRIPTION_STATE_CANCELED',
    'SUBSCRIPTION_STATE_EXPIRED',
    'OTHER',
  ].map((s) =>
    google.normalizeSubscription(
      {
        ...activeGoogleSub,
        subscriptionState: s,
        canceledStateContext: { userInitiatedCancellation: { cancelTime: pastIso } },
      },
      'pro_monthly',
    ),
  )

  const wrapRtdn = (obj) => ({
    message: { data: Buffer.from(JSON.stringify(obj)).toString('base64') },
  })
  const rtdnTest = await google.paymentProvider.parseNotification(
    wrapRtdn({ testNotification: { version: '1.0' } }),
  )
  const rtdnWrongPkg = await google.paymentProvider.parseNotification(
    wrapRtdn({
      packageName: 'com.other',
      voidedPurchaseNotification: { orderId: 'o1', purchaseToken: 't1' },
    }),
  )
  const rtdnVoided = await google.paymentProvider.parseNotification(
    wrapRtdn({
      packageName: 'com.example.android',
      voidedPurchaseNotification: { orderId: 'GPA.9', purchaseToken: 't9' },
    }),
  )
  googleQueue = [
    { body: { orderId: 'GPA.otp1', purchaseState: 0, acknowledgementState: 0 } },
    { body: {} },
  ]
  const rtdnOneTime = await google.paymentProvider.parseNotification(
    wrapRtdn({
      packageName: 'com.example.android',
      oneTimeProductNotification: { notificationType: 1, sku: 'coins', purchaseToken: 'ot1' },
    }),
  )
  googleQueue = [{ body: activeGoogleSub }]
  const rtdnRenew = await google.paymentProvider.parseNotification(
    wrapRtdn({
      packageName: 'com.example.android',
      subscriptionNotification: {
        notificationType: 2,
        subscriptionId: 'pro_monthly',
        purchaseToken: 'st1',
      },
    }),
  )
  googleQueue = [{ body: expiredGoogleSub }]
  const rtdnExpired = await google.paymentProvider.parseNotification(
    wrapRtdn({
      packageName: 'com.example.android',
      subscriptionNotification: {
        notificationType: 13,
        subscriptionId: 'pro_monthly',
        purchaseToken: 'st2',
      },
    }),
  )
  googleQueue = [{ body: activeGoogleSub }]
  const rtdnContradict = await google.paymentProvider.parseNotification(
    wrapRtdn({
      packageName: 'com.example.android',
      subscriptionNotification: {
        notificationType: 13,
        subscriptionId: 'pro_monthly',
        purchaseToken: 'st3',
      },
    }),
  )

  out.google = {
    serviceKeyJson,
    futureIso,
    pastIso,
    activeGoogleSub,
    onHoldSub,
    expiredGoogleSub,
    missingKeyErr,
    badJsonErr,
    missingPkgErr,
    googleCalls,
    verifiedPurchase,
    verifiedOnHold,
    normalizedStates,
    rtdnTest,
    rtdnWrongPkg,
    rtdnVoided,
    rtdnOneTime,
    rtdnRenew,
    rtdnExpired,
    rtdnContradict,
  }
}

// 3. @molecule/api-payments-paypal
{
  const bond = await import('@molecule/api-bond')
  const paypal = await import('@molecule/api-payments-paypal')
  delete process.env.PAYPAL_CLIENT_ID
  delete process.env.PAYPAL_CLIENT_SECRET
  delete process.env.PAYPAL_WEBHOOK_ID
  process.env.PAYPAL_BASE_URL = 'https://api-m.sandbox.paypal.test///'
  process.env.APP_ORIGIN = 'https://app.example.test'

  let missingIdErr
  try {
    await paypal.paymentProvider.verifySubscription('I-123')
  } catch (e) {
    missingIdErr = errShape(e)
  }

  process.env.PAYPAL_CLIENT_ID = 'pp_cid'
  process.env.PAYPAL_CLIENT_SECRET = 'pp_sec'
  const paypalCalls = []
  let paypalQueue = []
  fetchHandler = async (url, init) => {
    paypalCalls.push({ url, method: init.method || 'GET', body: init.body })
    const reply = paypalQueue.shift() ?? { status: 200, body: {} }
    if (reply.status === 204) return new Response(null, { status: 204 })
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      statusText: reply.statusText ?? 'OK',
      headers: { 'content-type': 'application/json' },
    })
  }

  const nextBilling = new Date(futureMs).toISOString()
  const activePpSub = {
    id: 'I-SUB1',
    status: 'ACTIVE',
    plan_id: 'P-1',
    custom_id: 'u_1',
    create_time: new Date(pastMs).toISOString(),
    subscriber: { payer_id: 'PAYER1' },
    billing_info: { next_billing_time: nextBilling },
    links: [{ rel: 'approve', href: 'https://paypal.test/approve/I-SUB1' }],
  }
  const planObj = { id: 'P-1', product_id: 'PROD-1' }

  paypalQueue = [
    { body: { access_token: 'pp_tok', expires_in: 3600 } },
    { body: { id: 'PROD-1' } },
    { body: { id: 'P-1' } },
    { body: activePpSub },
    { body: activePpSub },
    { body: planObj },
    {
      body: {
        id: 'ORD-1',
        status: 'APPROVED',
        payer: { payer_id: 'P2' },
        purchase_units: [{ reference_id: 'pack_1', custom_id: 'u_2' }],
      },
    },
    {
      body: {
        id: 'ORD-1',
        status: 'COMPLETED',
        payer: { payer_id: 'P2' },
        purchase_units: [
          { reference_id: 'pack_1', custom_id: 'u_2', payments: { captures: [{ id: 'CAP-1' }] } },
        ],
      },
    },
    { body: { id: 'ORD-2', status: 'CREATED' } },
  ]
  const prod = await paypal.createProduct({ name: 'Pro' })
  const plan = await paypal.createPlan({
    productId: 'PROD-1',
    name: 'Pro Mo',
    interval: 'MONTH',
    price: '12.00',
  })
  const createdSub = await paypal.createSubscription({
    planId: 'P-1',
    returnUrl: 'https://app.test/ok',
    cancelUrl: 'https://app.test/no',
    customId: 'u_1',
    quantity: 2,
    idempotencyKey: 'idem1',
  })
  const verifiedSub = await paypal.paymentProvider.verifySubscription('I-SUB1')
  const verifiedOrder = await paypal.paymentProvider.verifySubscription('ORD-1')
  const unapprovedOrder = await paypal.paymentProvider.verifySubscription('ORD-2')

  let missingWhErr
  try {
    await paypal.verifyWebhookSignature({
      authAlgo: 'SHA256',
      certUrl: 'https://c',
      transmissionId: 't1',
      transmissionSig: 's1',
      transmissionTime: '2026-01-01',
      webhookEvent: {},
    })
  } catch (e) {
    missingWhErr = errShape(e)
  }

  process.env.PAYPAL_WEBHOOK_ID = 'WH-1'
  paypalQueue = [
    { body: { verification_status: 'SUCCESS' } },
    { body: planObj },
    { body: { verification_status: 'SUCCESS' } },
    { body: activePpSub },
    { body: planObj },
    { body: { verification_status: 'FAILURE' } },
  ]
  const whHdrs = {
    'paypal-auth-algo': 'SHA256',
    'paypal-cert-url': 'https://c',
    'paypal-transmission-id': 't1',
    'paypal-transmission-sig': 's1',
    'paypal-transmission-time': '2026-01-01',
  }
  const whSub = await paypal.paymentProvider.handleWebhookEvent({
    headers: whHdrs,
    rawBody: JSON.stringify({
      id: 'E1',
      event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
      resource: activePpSub,
    }),
  })
  const whSale = await paypal.paymentProvider.handleWebhookEvent({
    headers: whHdrs,
    rawBody: JSON.stringify({
      id: 'E2',
      event_type: 'PAYMENT.SALE.COMPLETED',
      resource: { billing_agreement_id: 'I-SUB1' },
    }),
  })
  const whFail = await paypal.paymentProvider.handleWebhookEvent({
    headers: whHdrs,
    rawBody: JSON.stringify({
      id: 'E3',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: activePpSub,
    }),
  })

  bond.bond('paymentRecords', {
    findByUserId: async (uid) =>
      uid === 'u_existing' ? { data: { subscriptionId: 'I-SUB1' } } : null,
  })
  paypalQueue = [
    { body: activePpSub },
    { body: { ...activePpSub, links: [] } },
    { status: 204 },
    { status: 404, body: { name: 'RESOURCE_NOT_FOUND', message: 'Not found', debug_id: 'dbg_1' } },
  ]
  const updNew = await paypal.paymentProvider.updateSubscription({
    userId: 'u_new',
    newProductId: 'P-1',
  })
  const updRevise = await paypal.paymentProvider.updateSubscription({
    userId: 'u_existing',
    newProductId: 'P-2',
  })
  const canceled = await paypal.paymentProvider.cancelSubscription({ userId: 'u_existing' })
  let apiErr
  try {
    await paypal.getOrder('missing')
  } catch (e) {
    apiErr = errShape(e)
  }
  bond.unbond('paymentRecords')

  const statusMap = [
    'APPROVAL_PENDING',
    'APPROVED',
    'ACTIVE',
    'SUSPENDED',
    'CANCELLED',
    'EXPIRED',
    'OTHER',
  ].map((s) => paypal.normalizeSubscriptionStatus(s))
  const normSub = paypal.normalizeSubscription(activePpSub, planObj)

  out.paypal = {
    nextBilling,
    activePpSub,
    planObj,
    missingIdErr,
    missingWhErr,
    prod,
    plan,
    createdSub,
    verifiedSub,
    verifiedOrder,
    unapprovedOrder,
    whSub,
    whSale,
    whFail,
    updNew,
    updRevise,
    canceled,
    apiErr,
    statusMap,
    normSub,
    paypalCallsCount: paypalCalls.length,
  }
}

// 4. @molecule/api-payments-revenuecat
{
  const rc = await import('@molecule/api-payments-revenuecat')
  delete process.env.REVENUECAT_SECRET_API_KEY
  delete process.env.REVENUECAT_WEBHOOK_AUTHORIZATION
  delete process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET
  delete process.env.REVENUECAT_ALLOW_SANDBOX
  process.env.REVENUECAT_BASE_URL = 'https://rc.example.test/v1/'

  let missingKeyErr
  try {
    await rc.paymentProvider.verifyReceipt('user_1', 'pro')
  } catch (e) {
    missingKeyErr = errShape(e)
  }

  let missingWhAuthErr
  try {
    rc.authenticateWebhook('{}', {})
  } catch (e) {
    missingWhAuthErr = errShape(e)
  }

  process.env.REVENUECAT_SECRET_API_KEY = 'sk_rc_123'
  const rcSub = {
    expires_date: new Date(futureMs).toISOString(),
    purchase_date: new Date(pastMs).toISOString(),
    store_transaction_id: 987654321,
    is_sandbox: false,
    period_type: 'normal',
  }
  const rcRefunded = { ...rcSub, refunded_at: new Date(pastMs).toISOString() }
  const rcSandbox = { ...rcSub, is_sandbox: true }
  const subscriber = {
    original_app_user_id: 'orig_user_1',
    entitlements: {
      pro: {
        product_identifier: 'com.app.pro',
        expires_date: rcSub.expires_date,
        purchase_date: rcSub.purchase_date,
      },
      lifetime: {
        product_identifier: 'one_time',
        expires_date: null,
        purchase_date: rcSub.purchase_date,
      },
    },
    subscriptions: {
      'com.app.pro': rcSub,
      'com.app.refunded': rcRefunded,
      'com.app.sb': rcSandbox,
    },
    non_subscriptions: { one_time: [{ id: 'ot_1', purchase_date: rcSub.purchase_date }] },
  }

  let rcQueue = [
    { status: 200, body: { subscriber } },
    { status: 200, body: { subscriber } },
    { status: 200, body: { subscriber } },
    { status: 401, body: { code: 7102, message: 'Invalid credentials' } },
  ]
  fetchHandler = async () => {
    const reply = rcQueue.shift() ?? { status: 200, body: { subscriber } }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    })
  }

  const verifiedEnt = await rc.paymentProvider.verifyReceipt('alias_1', 'pro')
  const verifiedRef = await rc.paymentProvider.verifyReceipt('alias_1', 'com.app.refunded')
  const verifiedSbBlocked = await rc.paymentProvider.verifyReceipt('alias_1', 'com.app.sb')
  let apiErr
  try {
    await rc.getSubscriber('bad')
  } catch (e) {
    apiErr = errShape(e)
  }

  const foundNonSub = rc.findSubscription(subscriber, 'lifetime')
  const normActive = rc.normalizeSubscription('com.app.pro', rcSub)
  const normTrial = rc.normalizeSubscription('com.app.pro', { ...rcSub, period_type: 'trial' })
  const normPaused = rc.normalizeSubscription('com.app.pro', {
    ...rcSub,
    auto_resume_date: rcSub.expires_date,
  })
  const normPastDue = rc.normalizeSubscription('com.app.pro', {
    ...rcSub,
    billing_issues_detected_at: rcSub.purchase_date,
  })
  const normCanceled = rc.normalizeSubscription('com.app.pro', rcRefunded)

  process.env.REVENUECAT_WEBHOOK_AUTHORIZATION = 'Bearer rc_shared'
  process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET = 'rc_hmac_sec'
  const whNow = 1_750_000_000_000
  const whTs = Math.floor(whNow / 1000)
  const signRc = (raw, ts = whTs) =>
    `t=${ts},v1=${crypto.createHmac('sha256', 'rc_hmac_sec').update(`${ts}.${raw}`).digest('hex')}`
  const whBodies = [
    { api_version: '1.0', event: { type: 'TEST' } },
    {
      api_version: '1.0',
      event: {
        type: 'INITIAL_PURCHASE',
        environment: 'PRODUCTION',
        original_app_user_id: 'u1',
        app_user_id: 'alias',
        product_id: 'com.app.pro',
        entitlement_ids: ['pro'],
        expiration_at_ms: futureMs,
        period_type: 'NORMAL',
      },
    },
    {
      api_version: '1.0',
      event: {
        type: 'CANCELLATION',
        cancel_reason: 'UNSUBSCRIBE',
        environment: 'PRODUCTION',
        original_app_user_id: 'u1',
        product_id: 'com.app.pro',
        expiration_at_ms: futureMs,
      },
    },
    {
      api_version: '1.0',
      event: {
        type: 'CANCELLATION',
        cancel_reason: 'CUSTOMER_SUPPORT',
        environment: 'PRODUCTION',
        original_app_user_id: 'u1',
        product_id: 'com.app.pro',
        expiration_at_ms: futureMs,
      },
    },
    { api_version: '1.0', event: { type: 'TRANSFER', environment: 'PRODUCTION' } },
    {
      api_version: '1.0',
      event: {
        type: 'INITIAL_PURCHASE',
        environment: 'SANDBOX',
        original_app_user_id: 'u1',
        product_id: 'com.app.pro',
        expiration_at_ms: futureMs,
      },
    },
  ]
  const whParsed = whBodies.map((b) => rc.parseWebhookEvent(b, whNow))
  const validRaw = JSON.stringify(whBodies[1])
  const authOk = rc.authenticateWebhook(
    validRaw,
    { authorization: 'Bearer rc_shared', 'x-revenuecat-webhook-signature': signRc(validRaw) },
    whNow,
  )
  const authBadSig = rc.authenticateWebhook(
    validRaw,
    {
      authorization: 'Bearer rc_shared',
      'x-revenuecat-webhook-signature': signRc(validRaw, whTs - 1000),
    },
    whNow,
  )
  const authBadHdr = rc.authenticateWebhook(
    validRaw,
    { authorization: 'Bearer wrong', 'x-revenuecat-webhook-signature': signRc(validRaw) },
    whNow,
  )

  out.revenuecat = {
    whNow,
    rcSub,
    rcRefunded,
    rcSandbox,
    subscriber,
    missingKeyErr,
    missingWhAuthErr,
    verifiedEnt,
    verifiedRef,
    verifiedSbBlocked,
    apiErr,
    foundNonSub,
    normalized: [normActive, normTrial, normPaused, normPastDue, normCanceled],
    whBodies,
    whParsed,
    validRaw,
    validSig: signRc(validRaw),
    expiredSig: signRc(validRaw, whTs - 1000),
    authResults: [authOk, authBadSig, authBadHdr],
  }
}

// 5. @molecule/api-payments-stripe
{
  const bond = await import('@molecule/api-bond')
  const stripe = await import('@molecule/api-payments-stripe')
  delete process.env.STRIPE_SECRET_KEY
  delete process.env.STRIPE_WEBHOOK_SECRET
  delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET
  process.env.APP_ORIGIN = 'https://app.example.test'

  let missingKeyErr
  try {
    await stripe.paymentProvider.verifySubscription('sub_1')
  } catch (e) {
    missingKeyErr = errShape(e)
  }

  process.env.STRIPE_SECRET_KEY = 'sk_test_fixture'
  let missingWhErr
  try {
    stripe.verifyWebhookSignature('{}', 't=1,v1=aa')
  } catch (e) {
    missingWhErr = errShape(e)
  }

  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_1'
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect_1'
  const whNowSec = Math.floor(Date.now() / 1000)
  const signStripe = (body, secret, ts = whNowSec) =>
    `t=${ts},v1=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`

  const stripeSubRaw = {
    id: 'sub_1',
    status: 'active',
    customer: 'cus_1',
    cancel_at_period_end: false,
    canceled_at: null,
    current_period_start: pastSec,
    current_period_end: futureSec,
    items: {
      data: [
        {
          id: 'si_1',
          quantity: 2,
          current_period_start: pastSec,
          current_period_end: futureSec,
          price: { id: 'price_pro', product: 'prod_pro' },
        },
      ],
    },
  }
  const subEventBody = JSON.stringify({
    id: 'evt_1',
    type: 'customer.subscription.updated',
    data: { object: stripeSubRaw },
  })
  const validSig = signStripe(subEventBody, 'whsec_test_1')
  const whVerified = await stripe.paymentProvider.handleWebhookEvent({
    rawBody: subEventBody,
    headers: { 'Stripe-Signature': validSig },
  })
  const whBad = await stripe.paymentProvider.handleWebhookEvent({
    rawBody: subEventBody,
    headers: { 'stripe-signature': 't=1,v1=deadbeef' },
  })

  const connectBody = JSON.stringify({
    id: 'evt_c1',
    type: 'account.updated',
    data: { object: { id: 'acct_1', charges_enabled: true } },
  })
  const connectSig = signStripe(connectBody, 'whsec_connect_1')
  const connectEvent = stripe.processConnectWebhook(
    { 'stripe-signature': connectSig, 'stripe-account': 'acct_1' },
    connectBody,
  )

  let stripeQueue = []
  const stripeCalls = []
  httpsHandler = (req) => {
    stripeCalls.push({
      method: req.method,
      path: req.path,
      body: req.body,
      stripeAccount: req.headers['Stripe-Account'],
    })
    return stripeQueue.shift() ?? { status: 200, body: {} }
  }

  stripeQueue = [
    { body: { id: 'cs_1', url: 'https://checkout.stripe.test/1', subscription: 'sub_1' } },
    { body: stripeSubRaw },
    { body: { id: 'cus_new' } },
    { body: { id: 'seti_1', client_secret: 'seti_sec_1' } },
    {
      body: {
        id: 'pm_1',
        customer: 'cus_1',
        card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2029 },
      },
    },
    { body: { id: 'pm_1' } },
    { body: { id: 'ii_1', amount: 500 } },
    { body: { id: 'cus_1', invoice_settings: { default_payment_method: 'pm_1' } } },
    { body: { id: 'pi_1', status: 'succeeded', amount_received: 1500 } },
    { body: { id: 'cus_2', invoice_settings: {} } },
    { body: { data: [] } },
    { body: { id: 'acct_1' } },
    { body: { url: 'https://connect.stripe.test/onboard', expires_at: futureSec } },
    {
      body: {
        id: 'tr_1',
        amount: 1000,
        currency: 'usd',
        destination: 'acct_1',
        transfer_group: 'ord_1',
      },
    },
    {
      body: {
        id: 'po_1',
        amount: 900,
        currency: 'usd',
        status: 'pending',
        arrival_date: futureSec,
      },
    },
    {
      body: {
        id: 'acct_1',
        charges_enabled: true,
        payouts_enabled: false,
        type: 'express',
        requirements: { currently_due: ['external_account'] },
      },
    },
  ]
  const verifiedSub = await stripe.paymentProvider.verifySubscription('cs_1')
  const setupIntent = await stripe.createSetupIntent({
    metadata: { userId: 'u1' },
    idempotencyKey: 'k1',
  })
  const pm = await stripe.retrievePaymentMethod('pm_1')
  const detached = await stripe.detachPaymentMethod('pm_1')
  const overage = await stripe.reportUsageOverage({
    customerId: 'cus_1',
    amountCents: 500,
    priceId: 'price_ov',
    idempotencyKey: 'ov_1',
  })
  const charged = await stripe.chargeOffSession({
    customerId: 'cus_1',
    amountCents: 1500,
    idempotencyKey: 'ch_1',
  })
  const noCard = await stripe.chargeOffSession({
    customerId: 'cus_2',
    amountCents: 1500,
    idempotencyKey: 'ch_2',
  })
  const acct = await stripe.createConnectedAccount({
    type: 'express',
    country: 'US',
    email: 'seller@test.com',
    businessProfile: { name: 'Shop' },
  })
  const link = await stripe.createAccountLink({
    accountId: 'acct_1',
    returnUrl: 'https://app.test/r',
    refreshUrl: 'https://app.test/rf',
    type: 'account_onboarding',
  })
  const transfer = await stripe.createTransfer({
    amount: 1000,
    currency: 'usd',
    destination: 'acct_1',
    transferGroup: 'ord_1',
  })
  const payout = await stripe.createPayout({ accountId: 'acct_1', amount: 900, currency: 'usd' })
  const acctStatus = await stripe.getAccountStatus('acct_1')

  bond.bond('paymentRecords', {
    findByUserId: async (uid) => {
      if (uid === 'u_active') return { data: { subscriptionId: 'sub_1', customerId: 'cus_1' } }
      if (uid === 'u_past_due') return { data: { subscriptionId: 'sub_pd', customerId: 'cus_pd' } }
      return null
    },
  })
  stripeQueue = [
    { body: stripeSubRaw },
    { body: stripeSubRaw },
    { body: { ...stripeSubRaw, id: 'sub_pd', status: 'past_due' } },
    { body: { id: 'cs_new', url: 'https://checkout.stripe.test/new' } },
    { body: stripeSubRaw },
    { body: { ...stripeSubRaw, cancel_at_period_end: true } },
    { body: { id: 'bps_1', url: 'https://billing.stripe.test/p1' } },
  ]
  const updInPlace = await stripe.paymentProvider.updateSubscription({
    userId: 'u_active',
    newProductId: 'price_team',
    quantity: 3,
  })
  const updPastDue = await stripe.paymentProvider.updateSubscription({
    userId: 'u_past_due',
    newProductId: 'price_team',
  })
  const updNew = await stripe.paymentProvider.updateSubscription({
    userId: 'u_fresh',
    newProductId: 'price_pro',
    quantity: 2,
  })
  const canceled = await stripe.paymentProvider.cancelSubscription({ userId: 'u_active' })
  const portal = await stripe.paymentProvider.createPortalSession({
    userId: 'u_active',
    returnUrl: 'https://app.example.test/billing',
  })
  bond.unbond('paymentRecords')

  const statusMap = [
    'active',
    'canceled',
    'incomplete',
    'incomplete_expired',
    'past_due',
    'paused',
    'trialing',
    'unpaid',
    'other',
  ].map((s) => stripe.normalizeSubscriptionStatus(s))

  out.stripe = {
    whNowSec,
    stripeSubRaw,
    subEventBody,
    validSig,
    connectBody,
    connectSig,
    missingKeyErr,
    missingWhErr,
    whVerified,
    whBad,
    connectEvent,
    verifiedSub,
    setupIntent,
    pm,
    detached,
    overage,
    charged,
    noCard,
    acct,
    link,
    transfer,
    payout,
    acctStatus,
    updInPlace,
    updPastDue,
    updNew,
    canceled,
    portal,
    statusMap,
    payoutStripeAccount: stripeCalls.find((c) => c.path === '/v1/payouts')?.stripeAccount,
  }
}

// 6. @molecule/api-billing-routes
{
  const expressMod = await import('express')
  const express = expressMod.default
  const bond = await import('@molecule/api-bond')
  const billing = await import('@molecule/api-billing-routes')

  let emptyTiersErr
  try {
    billing.defineTiers([])
  } catch (e) {
    emptyTiersErr = e.message
  }
  let dupTiersErr
  try {
    billing.defineTiers([
      { id: 'free', name: 'Free', features: [] },
      { id: 'free', name: 'Free2', features: [] },
    ])
  } catch (e) {
    dupTiersErr = e.message
  }

  const tierDefs = [
    { id: 'free', name: 'Free', features: ['basic'], priceMonthly: 0, limits: { projects: 3 } },
    {
      id: 'pro_mo',
      name: 'Pro',
      features: ['all'],
      priceMonthly: 1200,
      stripePriceId: 'price_pro_mo',
      limits: { projects: 50 },
    },
    {
      id: 'pro_yr',
      name: 'Pro Yearly',
      features: ['all'],
      priceYearly: 12000,
      stripePriceId: 'price_pro_yr',
      limits: { projects: 50 },
    },
  ]
  const tiers = billing.defineTiers(tierDefs)
  let unknownTierErr
  try {
    tiers.requireTier('nope')
  } catch (e) {
    unknownTierErr = e.message
  }
  const tierAtLeastChecks = [
    tiers.tierAtLeast('pro_yr', 'pro_mo'),
    tiers.tierAtLeast('free', 'pro_mo'),
    tiers.tierAtLeast('missing', 'free'),
  ]

  process.env.APP_ORIGIN = 'https://app.example.test'
  const portalReturnUrls = []
  const fakeProvider = {
    providerName: 'stripe',
    async updateSubscription({ userId, newProductId }) {
      if (userId === 'u_cfg')
        throw Object.assign(new Error('STRIPE_SECRET_KEY is not set.'), {
          statusCode: 503,
          errorKey: 'config.notConfigured',
        })
      if (userId === 'u_inplace') return { updated: true, subscription: { autoRenews: true } }
      return { updated: false, checkoutUrl: `https://checkout.test/${userId}/${newProductId}` }
    },
    async cancelSubscription({ userId }) {
      return userId === 'u_active'
    },
    async createPortalSession({ returnUrl }) {
      portalReturnUrls.push(returnUrl)
      return { id: 'bps_1', url: `https://portal.test/?ret=${encodeURIComponent(returnUrl)}` }
    },
  }

  bond.bond('datastore', {
    findById: async (_table, id) => {
      if (id === 'u_pro')
        return { planKey: 'pro_mo', planExpiresAt: new Date(futureMs).toISOString() }
      if (id === 'u_exp')
        return { planKey: 'pro_mo', planExpiresAt: new Date(pastMs).toISOString() }
      return { planKey: null }
    },
  })

  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const uid = req.headers['x-user-id']
    if (uid) res.locals.session = { userId: String(uid) }
    next()
  })
  app.use('/billing', billing.createBillingRoutes({ tiers, provider: fakeProvider }))
  app.use('/readonly', billing.createBillingRoutes({ tiers, provider: { providerName: 'apple' } }))

  const server = http.createServer(app)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const hit = async (method, path, body, uid) => {
    const res = await origFetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(uid ? { 'x-user-id': uid } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: await res.json() }
  }

  const responses = {
    tiers: await hit('GET', '/billing/tiers'),
    tiersReadonly: await hit('GET', '/readonly/tiers'),
    statusUnauth: await hit('GET', '/billing/status'),
    statusPro: await hit('GET', '/billing/status', undefined, 'u_pro'),
    statusExpired: await hit('GET', '/billing/status', undefined, 'u_exp'),
    checkoutUnauth: await hit('POST', '/billing/checkout', { priceId: 'price_pro_mo' }),
    checkoutEmpty: await hit('POST', '/billing/checkout', { priceId: '' }, 'u1'),
    checkoutUnknown: await hit('POST', '/billing/checkout', { priceId: 'price_evil' }, 'u1'),
    checkoutNew: await hit('POST', '/billing/checkout', { priceId: 'price_pro_mo' }, 'u1'),
    checkoutInPlace: await hit(
      'POST',
      '/billing/checkout',
      { priceId: 'price_pro_yr' },
      'u_inplace',
    ),
    checkoutConfigErr: await hit('POST', '/billing/checkout', { priceId: 'price_pro_mo' }, 'u_cfg'),
    cancelOk: await hit('POST', '/billing/cancel', {}, 'u_active'),
    cancelNone: await hit('POST', '/billing/cancel', {}, 'u_free'),
    portalPath: await hit('POST', '/billing/portal', { returnPath: '/settings/billing' }, 'u1'),
    portalSameOrigin: await hit(
      'POST',
      '/billing/portal',
      { returnUrl: 'https://app.example.test/account' },
      'u1',
    ),
    portalEvil: await hit(
      'POST',
      '/billing/portal',
      { returnUrl: 'https://evil.test/phish' },
      'u1',
    ),
    portalDoubleSlash: await hit('POST', '/billing/portal', { returnPath: '//evil.test' }, 'u1'),
    portalUnsupported: await hit('POST', '/readonly/portal', {}, 'u1'),
  }
  server.close()
  bond.unbond('datastore')

  out.billingRoutes = {
    tierDefs,
    emptyTiersErr,
    dupTiersErr,
    unknownTierErr,
    tierAtLeastChecks,
    portalReturnUrls,
    responses,
  }
}

https.request = origHttpsRequest
globalThis.fetch = origFetch
console.log(JSON.stringify(out))
