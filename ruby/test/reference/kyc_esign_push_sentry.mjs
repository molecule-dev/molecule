import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { PassThrough } from 'node:stream'
import zlib from 'node:zlib'

const bondCore = await import('@molecule/api-bond')
const silentLog = () => {}
bondCore.bond('logger', {
  trace: silentLog,
  debug: silentLog,
  info: silentLog,
  warn: silentLog,
  error: silentLog,
})

const origFetch = globalThis.fetch
const origHttpsRequest = https.request

const errShape = (e) => ({
  message: e.message,
  ...(e.errorKey ? { errorKey: e.errorKey } : {}),
  ...(e.statusCode !== undefined ? { statusCode: e.statusCode } : {}),
  ...(e.fcmErrorCode !== undefined ? { fcmErrorCode: e.fcmErrorCode } : {}),
  ...(e.body !== undefined ? { body: e.body } : {}),
})

const out = {}

// 7. @molecule/api-kyc-stripe-identity
{
  const kyc = await import('@molecule/api-kyc-stripe-identity')
  delete process.env.STRIPE_SECRET_KEY
  delete process.env.STRIPE_IDENTITY_WEBHOOK_SECRET

  const uncfg = kyc.createProvider({ apiBaseUrl: 'https://stripe-id.example.test' })
  let missingKeyErr
  try {
    await uncfg.createVerificationSession({ userId: 'u1', type: 'document' })
  } catch (e) {
    missingKeyErr = errShape(e)
  }
  let missingWhErr
  try {
    await uncfg.processWebhook({ 'stripe-signature': 't=1,v1=aa' }, '{}')
  } catch (e) {
    missingWhErr = errShape(e)
  }

  const kycCalls = []
  let kycQueue = []
  const stubFetch = async (url, init) => {
    kycCalls.push({
      url: String(url),
      method: init.method,
      headers: init.headers,
      body: init.body ?? null,
    })
    const reply = kycQueue.shift() ?? { status: 200, body: {} }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const prov = kyc.createProvider({
    secretKey: 'sk_kyc_secret_leak_check',
    webhookSecret: 'whsec_kyc_1',
    apiBaseUrl: 'https://stripe-id.example.test',
    apiVersion: '2024-06-20',
    fetch: stubFetch,
  })

  kycQueue = [
    { body: { id: 'vs_1', url: 'https://verify.stripe.test/vs_1', expires_at: 1800000000 } },
    {
      body: {
        id: 'vs_1',
        status: 'requires_action',
        type: 'document',
        last_error: { code: 'doc_expired', reason: 'Expired ID' },
      },
    },
    { body: { id: 'vs_1', status: 'canceled', type: 'document' } },
    {
      status: 404,
      body: { error: { code: 'resource_missing', message: 'secret sk_kyc_secret_leak_check' } },
    },
  ]
  const created = await prov.createVerificationSession({
    userId: 'user_42',
    type: 'document',
    returnUrl: 'https://app.test/kyc/done',
    metadata: { plan: 'pro' },
  })
  const status = await prov.getVerificationStatus('vs_1')
  const canceled = await prov.cancelVerificationSession('vs_1')
  let sanitizedErr
  try {
    await prov.getVerificationStatus('vs_missing')
  } catch (e) {
    sanitizedErr = errShape(e)
  }

  const nowMs = Date.now()
  const ts = Math.floor(nowMs / 1000)
  const signKyc = (raw, stamp = ts) =>
    `t=${stamp},v1=0000,v1=${crypto.createHmac('sha256', 'whsec_kyc_1').update(`${stamp}.${raw}`).digest('hex')}`
  const whVerifiedBody = JSON.stringify({
    id: 'evt_k1',
    type: 'identity.verification_session.verified',
    data: {
      object: {
        id: 'vs_1',
        type: 'document',
        metadata: { molecule_user_id: 'user_42', plan: 'pro' },
      },
    },
  })
  const whReqInputBody = JSON.stringify({
    id: 'evt_k2',
    type: 'identity.verification_session.requires_input',
    data: {
      object: { id: 'vs_2', type: 'id_number', last_error: { code: 'bad_id', reason: 'Mismatch' } },
    },
  })
  const whVerified = await prov.processWebhook(
    { 'Stripe-Signature': signKyc(whVerifiedBody) },
    whVerifiedBody,
  )
  const whReqInput = await prov.processWebhook(
    { 'stripe-signature': signKyc(whReqInputBody) },
    whReqInputBody,
  )

  const whErrors = []
  for (const [hdrs, body] of [
    [{}, whVerifiedBody],
    [{ 'stripe-signature': 'garbage' }, whVerifiedBody],
    [{ 'stripe-signature': signKyc(whVerifiedBody, ts - 1000) }, whVerifiedBody],
    [{ 'stripe-signature': `t=${ts},v1=${'a'.repeat(64)}` }, whVerifiedBody],
    [{ 'stripe-signature': signKyc('{bad') }, '{bad'],
    [
      {
        'stripe-signature': signKyc(
          JSON.stringify({ id: 'e', type: 'other.event', data: { object: { id: 'vs_1' } } }),
        ),
      },
      JSON.stringify({ id: 'e', type: 'other.event', data: { object: { id: 'vs_1' } } }),
    ],
    [
      {
        'stripe-signature': signKyc(
          JSON.stringify({
            id: 'e',
            type: 'identity.verification_session.canceled',
            data: { object: {} },
          }),
        ),
      },
      JSON.stringify({
        id: 'e',
        type: 'identity.verification_session.canceled',
        data: { object: {} },
      }),
    ],
  ]) {
    try {
      await prov.processWebhook(hdrs, body)
      whErrors.push(null)
    } catch (e) {
      whErrors.push(e.message)
    }
  }

  out.kyc = {
    nowMs,
    missingKeyErr,
    missingWhErr,
    kycCalls,
    created,
    status,
    canceled,
    sanitizedErr,
    whVerifiedBody,
    whVerifiedSig: signKyc(whVerifiedBody),
    whReqInputBody,
    whReqInputSig: signKyc(whReqInputBody),
    whVerified,
    whReqInput,
    whExpiredSig: signKyc(whVerifiedBody, ts - 1000),
    whBadJsonSig: signKyc('{bad'),
    whUnsupportedBody: JSON.stringify({
      id: 'e',
      type: 'other.event',
      data: { object: { id: 'vs_1' } },
    }),
    whUnsupportedSig: signKyc(
      JSON.stringify({ id: 'e', type: 'other.event', data: { object: { id: 'vs_1' } } }),
    ),
    whMissingIdBody: JSON.stringify({
      id: 'e',
      type: 'identity.verification_session.canceled',
      data: { object: {} },
    }),
    whMissingIdSig: signKyc(
      JSON.stringify({
        id: 'e',
        type: 'identity.verification_session.canceled',
        data: { object: {} },
      }),
    ),
    whErrors,
  }
}

// 8. @molecule/api-esign-hellosign
{
  const hs = await import('@molecule/api-esign-hellosign')
  delete process.env.HELLOSIGN_API_KEY
  let missingKeyErr
  try {
    await hs.getSignatureRequest('sr_1')
  } catch (e) {
    missingKeyErr = errShape(e)
  }

  process.env.HELLOSIGN_API_KEY = 'hs_secret_key_99'
  const hsCalls = []
  let hsQueue = []
  globalThis.fetch = async (url, init = {}) => {
    const isForm = init.body instanceof FormData
    const recordedBody = isForm
      ? [...init.body.entries()].map(([k, v]) => [
          k,
          typeof v === 'string' ? v : `<blob:${v.size}>`,
        ])
      : (init.body ?? null)
    hsCalls.push({
      url: String(url),
      method: init.method || 'GET',
      auth: init.headers?.Authorization,
      body: recordedBody,
    })
    const reply = hsQueue.shift() ?? { status: 200, body: {} }
    if (reply.binary) {
      return new Response(Buffer.from(reply.binary, 'base64'), { status: reply.status ?? 200 })
    }
    return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const rawPending = {
    signature_request: {
      signature_request_id: 'sr_100',
      is_complete: false,
      signatures: [
        {
          signer_name: 'Alice',
          signer_email_address: 'alice@test.com',
          signer_role: 'Client',
          status_code: 'awaiting_signature',
        },
      ],
    },
  }
  const rawSigned = {
    signature_request: {
      signature_request_id: 'sr_100',
      is_complete: true,
      signatures: [
        {
          signer_name: 'Alice',
          signer_email_address: 'alice@test.com',
          status_code: 'signed',
          signed_at: 1750000100,
        },
        {
          signer_name: 'Bob',
          signer_email_address: 'bob@test.com',
          status_code: 'signed',
          signed_at: 1750000200,
        },
      ],
    },
  }
  const pdfB64 = Buffer.from('%PDF-1.7 signed-doc').toString('base64')

  hsQueue = [
    { body: rawPending },
    { body: rawPending },
    { body: rawPending },
    { body: rawSigned },
    { status: 200, body: '' },
    { binary: pdfB64 },
    { status: 500, body: 'upstream echo hs_secret_key_99 leaked' },
  ]
  const createBuf = await hs.createSignatureRequest({
    title: 'NDA',
    message: 'Please sign',
    signers: [{ name: 'Alice', email: 'alice@test.com', role: 'Client' }],
    ccs: ['legal@test.com'],
    document: Buffer.from('%PDF-raw'),
  })
  const createUrl = await hs.createSignatureRequest({
    title: 'MSA',
    signers: [{ name: 'Alice', email: 'alice@test.com' }],
    document: { url: 'https://files.test/msa.pdf' },
  })
  const createTpl = await hs.createSignatureRequest({
    title: 'Offer',
    signers: [{ name: 'Alice', email: 'alice@test.com' }],
    document: { templateId: 'tpl_1', prefill: { salary: 150000 } },
  })
  const fetched = await hs.getSignatureRequest('sr_100')
  await hs.cancelSignatureRequest('sr_100')
  const pdfBuf = await hs.getSignedDocument('sr_100')
  let redactedErr
  try {
    await hs.getSignatureRequest('sr_leak')
  } catch (e) {
    redactedErr = e.message
  }

  const hashFor = (time, type) =>
    crypto.createHmac('sha256', 'hs_secret_key_99').update(`${time}${type}`).digest('hex')
  const whEventObj = {
    event: {
      event_time: '1750000300',
      event_type: 'signature_request_canceled',
      event_hash: hashFor('1750000300', 'signature_request_canceled'),
      event_metadata: { related_signature_id: 'sig_2' },
    },
    signature_request: {
      signature_request_id: 'sr_100',
      signatures: [
        { signer_email_address: 'first@test.com', status_code: 'awaiting_signature' },
        { signer_email_address: 'decliner@test.com', status_code: 'declined' },
      ],
    },
  }
  const whWrapped = await hs.processWebhook({}, { json: JSON.stringify(whEventObj) })
  let whBadHashErr
  try {
    await hs.processWebhook(
      {},
      {
        event: {
          event_time: '1',
          event_type: 'signature_request_signed',
          event_hash: '0'.repeat(64),
        },
      },
    )
  } catch (e) {
    whBadHashErr = e.message
  }

  out.esign = {
    missingKeyErr,
    hsCalls,
    rawPending,
    rawSigned,
    pdfB64,
    createBuf,
    createUrl,
    createTpl,
    fetched,
    pdfResultB64: pdfBuf.toString('base64'),
    redactedErr,
    whEventObj,
    whWrapped,
    whBadHashErr,
  }
}

// 9. @molecule/api-push-notifications-fcm
{
  const fcm = await import('@molecule/api-push-notifications-fcm')
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  delete process.env.FCM_SERVICE_ACCOUNT_JSON
  delete process.env.FCM_PROJECT_ID
  delete process.env.FCM_CLIENT_EMAIL
  delete process.env.FCM_PRIVATE_KEY

  const uncfg = fcm.createProvider()
  let uncfgErr
  try {
    await uncfg.send('tok', { title: 'Hi' })
  } catch (e) {
    uncfgErr = e.message
  }

  const fixedNow = 1750000000
  const jwt = fcm.buildServiceAccountJwt(
    {
      clientEmail: 'fcm@test.iam.gserviceaccount.com',
      privateKey,
      tokenUri: 'https://oauth2.test/token',
    },
    fixedNow,
  )
  const msgNormal = fcm.buildFcmMessage(
    'dev_tok_1',
    {
      title: 'Hello',
      options: {
        body: 'World',
        image: 'https://img.test/a.png',
        tag: 'chat',
        icon: 'ic',
        badge: '5',
        data: { count: 2, label: 'ok' },
      },
    },
    { ttl: 120, urgency: 'high', topic: 'room_1' },
    fixedNow,
  )
  const msgSilent = fcm.buildFcmMessage(
    'dev_tok_2',
    { title: 'Ignored', options: { silent: true, data: { sync: true } } },
    { ttl: 30 },
    fixedNow,
  )

  const fcmCalls = []
  let fcmQueue = [
    { status: 200, body: { access_token: 'fcm_at_1', expires_in: 3600 } },
    { status: 200, body: { name: 'projects/proj-1/messages/m1' } },
    {
      status: 404,
      body: {
        error: {
          code: 404,
          message: 'Requested entity was not found.',
          status: 'NOT_FOUND',
          details: [{ errorCode: 'UNREGISTERED' }],
        },
      },
    },
    { status: 401, body: { error: { message: 'Auth expired' } } },
    { status: 200, body: { access_token: 'fcm_at_2', expires_in: 3600 } },
    { status: 200, body: { name: 'projects/proj-1/messages/m2' } },
  ]
  const fcmFetch = async (url, init) => {
    fcmCalls.push({
      url: String(url),
      method: init.method,
      auth: init.headers?.authorization ?? null,
    })
    const reply = fcmQueue.shift() ?? { status: 200, body: {} }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  const prov = fcm.createProvider({
    projectId: 'proj-1',
    clientEmail: 'fcm@test.iam.gserviceaccount.com',
    privateKey,
    tokenUri: 'https://oauth2.test/token',
    endpointBaseUrl: 'https://fcm.example.test',
    fetch: fcmFetch,
  })
  const sendManyRes = await prov.sendMany(['tok_ok', 'tok_dead'], { title: 'Ping' })
  let err401
  try {
    await prov.send('tok_auth', { title: 'Ping' })
  } catch (e) {
    err401 = errShape(e)
  }
  const afterRefresh = await prov.send('tok_ok2', { title: 'Ping' })

  out.fcm = {
    privateKey,
    publicKey,
    fixedNow,
    uncfgErr,
    jwt,
    msgNormal,
    msgSilent,
    fcmCalls,
    sendMany: sendManyRes.map((r) => ({
      token: r.token,
      result: r.result ?? null,
      error: r.error ? errShape(r.error) : null,
    })),
    err401,
    afterRefresh,
  }
}

// 10. @molecule/api-push-notifications-web-push
{
  const wpMod = await import('@molecule/api-push-notifications-web-push')
  delete process.env.VAPID_EMAIL
  delete process.env.VAPID_PUBLIC_KEY
  delete process.env.VAPID_PRIVATE_KEY

  const uncfg = wpMod.createProvider()
  let uncfgErr
  try {
    await uncfg.send(
      { endpoint: 'https://push.test/1', keys: { p256dh: 'a', auth: 'b' } },
      { title: 'Hi' },
    )
  } catch (e) {
    uncfgErr = e.message
  }

  const wp = wpMod.createProvider()
  const vapidKeys = wp.generateVapidKeys()
  const subKeys = wp.generateVapidKeys()
  const subAuth = crypto.randomBytes(16).toString('base64url')
  const subscription = {
    endpoint: 'https://push.example.test/sub/abc',
    keys: { p256dh: subKeys.publicKey, auth: subAuth },
  }

  wp.configure({
    email: 'ops@example.test',
    publicKey: vapidKeys.publicKey,
    privateKey: vapidKeys.privateKey,
  })
  const pubKey = wp.getPublicKey()

  const wpCalls = []
  let wpQueue = [
    { status: 201, headers: { location: 'https://push.example.test/msg/1' }, body: '' },
    { status: 410, headers: {}, body: 'Gone' },
  ]
  https.request = (opts, cb) => {
    const chunks = []
    const req = new EventEmitter()
    req.write = (c) => chunks.push(Buffer.from(c))
    req.setTimeout = () => req
    req.destroy = () => {}
    req.end = (c) => {
      if (c) chunks.push(Buffer.from(c))
      const rawBuf = Buffer.concat(chunks)
      wpCalls.push({
        host: opts.hostname || opts.host,
        path: opts.path,
        headers: opts.headers,
        bodyB64: rawBuf.toString('base64'),
      })
      const reply = wpQueue.shift() ?? { status: 201, headers: {}, body: '' }
      const res = new PassThrough()
      res.statusCode = reply.status
      res.headers = reply.headers
      queueMicrotask(() => {
        if (typeof cb === 'function') cb(res)
        req.emit('response', res)
        res.end(reply.body)
      })
    }
    return req
  }

  const sentOk = await wp.send(
    subscription,
    { title: 'Alert', options: { body: 'Hello' } },
    { ttl: 300, urgency: 'high', topic: 'alerts_1' },
  )
  const manyRes = await wp.sendMany([subscription], { title: 'GoneTest' })

  const validationErrors = []
  for (const [sub, opt] of [
    [subscription, { ttl: -1 }],
    [subscription, { urgency: 'urgent' }],
    [subscription, { topic: 'bad topic!' }],
    [subscription, { topic: 'a'.repeat(33) }],
  ]) {
    try {
      await wp.send(sub, { title: 'X' }, opt)
      validationErrors.push(null)
    } catch (e) {
      validationErrors.push(e.message)
    }
  }

  out.webPush = {
    uncfgErr,
    vapidKeys,
    subKeys,
    subAuth,
    subscription,
    pubKey,
    sentOk,
    manyErrorStatus: manyRes[0].error?.statusCode,
    wpFirstHeaders: wpCalls[0].headers,
    wpFirstBodyB64: wpCalls[0].bodyB64,
    validationErrors,
  }
}

// 11. @molecule/api-error-tracking-sentry
{
  https.request = origHttpsRequest
  globalThis.fetch = origFetch
  const sentry = await import('@molecule/api-error-tracking-sentry')
  delete process.env.SENTRY_DSN
  delete process.env.SENTRY_ENVIRONMENT
  delete process.env.SENTRY_TRACES_SAMPLE_RATE

  const noopExc = sentry.provider.captureException(new Error('ignored')) ?? null
  const noopMsg = sentry.provider.captureMessage('ignored') ?? null
  const noopFlush = await sentry.provider.flush(500)

  const received = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      const text =
        req.headers['content-encoding'] === 'gzip'
          ? zlib.gunzipSync(buf).toString('utf8')
          : buf.toString('utf8')
      const lines = text
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      received.push({ url: req.url, lines })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  process.env.SENTRY_DSN = `http://pubKey123@127.0.0.1:${port}/42`
  process.env.SENTRY_ENVIRONMENT = 'staging'
  process.env.SENTRY_TRACES_SAMPLE_RATE = '0.25'

  sentry.provider.setUser({
    id: 'u_7',
    email: 'u7@test.com',
    username: 'u7',
    ipAddress: '10.0.0.1',
  })
  const msgId = sentry.provider.captureMessage('disk almost full', 'warning', {
    tags: { service: 'worker' },
    extra: { pct: 95 },
    request: { method: 'POST', url: '/jobs' },
  })
  const excId = sentry.provider.captureException(new Error('db crashed'), {
    tags: { component: 'pool' },
    user: { id: 'u_override', ipAddress: '10.0.0.2' },
  })
  const flushed = await sentry.provider.flush(3000)
  server.close()

  const events = received.map((r) => {
    const ev = r.lines[2] || {}
    return {
      path: r.url.split('?')[0],
      level: ev.level,
      environment: ev.environment,
      message: ev.message,
      tags: ev.tags,
      user: ev.user,
      extra: ev.extra,
      exceptionType: ev.exception?.values?.[0]?.type,
      exceptionValue: ev.exception?.values?.[0]?.value,
    }
  })

  out.sentry = {
    noopExc,
    noopMsg,
    noopFlush,
    msgIdLen: msgId?.length,
    excIdLen: excId?.length,
    flushed,
    events,
  }
}

console.log(JSON.stringify(out))
