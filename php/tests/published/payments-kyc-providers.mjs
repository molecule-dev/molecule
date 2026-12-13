import { execFileSync } from 'node:child_process'
import { createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bond, unbond } from '@molecule/api-bond'
import { setClient as setHttpClient } from '@molecule/api-http'
import {
  createProvider as createStripeIdentity,
  verifyStripeSignature as verifyIdentitySignature,
} from '@molecule/api-kyc-stripe-identity'
import * as apple from '@molecule/api-payments-apple'
import * as google from '@molecule/api-payments-google'
import * as paypal from '@molecule/api-payments-paypal'
import * as revenuecat from '@molecule/api-payments-revenuecat'
import * as stripe from '@molecule/api-payments-stripe'
import Stripe from 'stripe'

const require = createRequire(import.meta.url)
const { Gaxios } = createRequire(require.resolve('@googleapis/androidpublisher'))(
  'googleapis-common',
)

const silentLogger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
bond('logger', silentLogger)
bond('config', {
  get: (key, defaultValue) => (process.env[key] !== undefined ? process.env[key] : defaultValue),
  has: (key) => process.env[key] !== undefined,
  getAll: () => ({ ...process.env }),
})

const target = process.argv[2] || 'all'
const origFetch = globalThis.fetch

function captureError(e) {
  return {
    error: e?.message ?? String(e),
    statusCode: e?.statusCode ?? null,
    errorKey: e?.errorKey ?? null,
    status: e?.status ?? null,
    code: e?.code ?? null,
    paypalName: e?.paypalName ?? null,
    debugId: e?.debugId ?? null,
  }
}

async function runCase(fn) {
  try {
    const result = await fn()
    return { ok: true, result: result === undefined ? null : result }
  } catch (e) {
    return { ok: false, ...captureError(e) }
  }
}

function makeFakeFetch(queue, requests) {
  return async (url, init = {}) => {
    const headers = {}
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v
        })
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) {
          headers[String(k).toLowerCase()] = String(v)
        }
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k.toLowerCase()] = v
        }
      }
    }
    requests.push({
      method: (init.method || 'GET').toUpperCase(),
      url: String(url),
      headers,
      body: init.body !== undefined && init.body !== null ? String(init.body) : '',
    })
    const next = queue.shift()
    if (!next) {
      throw new Error(`No queued fetch fixture for ${init.method || 'GET'} ${url}`)
    }
    if (next.throwAbort) {
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    }
    if (next.throwError) {
      throw new Error(next.throwError)
    }
    const status = next.status ?? 200
    const statusText = next.statusText ?? (status >= 200 && status < 300 ? 'OK' : 'Error')
    const rawBody =
      next.rawBody !== undefined
        ? next.rawBody
        : next.body !== undefined
          ? JSON.stringify(next.body)
          : ''
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText,
      headers: new Headers(next.headers ?? { 'content-type': 'application/json' }),
      text: async () => rawBody,
      json: async () => JSON.parse(rawBody),
      arrayBuffer: async () => Buffer.from(rawBody, 'utf8'),
    }
  }
}

async function runKycStripeIdentity() {
  const nowSec = Math.floor(Date.now() / 1000)
  const secretKey = 'sk_test_identity_fixture'
  const webhookSecret = 'whsec_identity_fixture'
  const baseUrl = 'https://api.stripe.test'
  const requests = []
  const queue = [
    {
      status: 200,
      body: {
        id: 'vs_001',
        url: 'https://verify.stripe.com/start/vs_001',
        expires_at: 1800000000,
        status: 'requires_input',
        type: 'document',
      },
    },
    {
      status: 200,
      body: {
        id: 'vs_002',
        url: null,
        status: 'requires_input',
        type: 'id_number',
      },
    },
    {
      status: 200,
      body: {
        id: 'vs_001',
        status: 'verified',
        type: 'document',
      },
    },
    {
      status: 200,
      body: {
        id: 'vs_003',
        status: 'requires_action',
        type: 'document',
        last_error: { code: 'document_unverified_other', reason: 'Blurry photo' },
      },
    },
    {
      status: 200,
      body: {
        id: 'vs_004',
        status: 'processing',
        type: 'address',
      },
    },
    {
      status: 200,
      body: {
        id: 'vs_005',
        status: 'unknown_state',
      },
    },
    {
      status: 200,
      body: {
        id: 'vs_001',
        status: 'canceled',
        type: 'document',
      },
    },
    {
      status: 401,
      body: { error: { code: 'api_key_invalid', message: 'secret echo sk_test_identity_fixture' } },
    },
    {
      status: 500,
      rawBody: 'not-json',
    },
    {
      throwAbort: true,
    },
    {
      status: 200,
      body: { status: 'verified' },
    },
  ]

  const provider = createStripeIdentity({
    secretKey,
    webhookSecret,
    apiBaseUrl: baseUrl,
    fetch: makeFakeFetch(queue, requests),
  })

  const fixturesCopy = queue.map((q) => ({ ...q }))
  const cases = {}

  cases.createDocument = await runCase(() =>
    provider.createVerificationSession({
      userId: 'u_42',
      type: 'document',
      returnUrl: 'https://app.example/kyc/done',
      metadata: { caseId: 'c_9' },
    }),
  )
  cases.createIdNumber = await runCase(() =>
    provider.createVerificationSession({
      userId: 'u_43',
      type: 'id_number',
    }),
  )
  cases.statusVerified = await runCase(() => provider.getVerificationStatus('vs_001'))
  cases.statusRequiresAction = await runCase(() => provider.getVerificationStatus('vs_003'))
  cases.statusProcessing = await runCase(() => provider.getVerificationStatus('vs_004'))
  cases.statusUnknown = await runCase(() => provider.getVerificationStatus('vs_005'))
  cases.cancelSession = await runCase(() => provider.cancelVerificationSession('vs_001'))
  cases.error401 = await runCase(() => provider.getVerificationStatus('vs_err1'))
  cases.error500 = await runCase(() => provider.getVerificationStatus('vs_err2'))
  cases.errorTimeout = await runCase(() => provider.getVerificationStatus('vs_err3'))
  cases.errorMissingId = await runCase(() => provider.getVerificationStatus('vs_err4'))

  delete process.env.STRIPE_SECRET_KEY
  delete process.env.STRIPE_IDENTITY_WEBHOOK_SECRET
  const unconfigured = createStripeIdentity({ apiBaseUrl: baseUrl, fetch: makeFakeFetch([], []) })
  cases.missingSecretKey = await runCase(() =>
    unconfigured.createVerificationSession({ userId: 'u1', type: 'document' }),
  )
  cases.missingWebhookSecret = await runCase(() => unconfigured.processWebhook({}, '{}'))

  const sign = (body, ts = nowSec, sec = webhookSecret) =>
    `t=${ts},v1=${createHmac('sha256', sec).update(`${ts}.${body}`).digest('hex')}`

  const verifiedPayload = JSON.stringify({
    id: 'evt_kyc_1',
    type: 'identity.verification_session.verified',
    data: {
      object: {
        id: 'vs_001',
        type: 'document',
        status: 'verified',
        metadata: { molecule_user_id: 'u_42', caseId: 'c_9' },
      },
    },
  })
  const requiresInputPayload = JSON.stringify({
    id: 'evt_kyc_2',
    type: 'identity.verification_session.requires_input',
    data: {
      object: {
        id: 'vs_002',
        type: 'id_number',
        status: 'requires_input',
        last_error: { code: 'id_number_mismatch', reason: 'Mismatch' },
      },
    },
  })
  const canceledPayload = JSON.stringify({
    id: 'evt_kyc_3',
    type: 'identity.verification_session.canceled',
    data: { object: { id: 'vs_003', type: 'document', status: 'canceled' } },
  })
  const unsupportedPayload = JSON.stringify({
    id: 'evt_kyc_4',
    type: 'identity.verification_session.created',
    data: { object: { id: 'vs_004' } },
  })
  const missingIdPayload = JSON.stringify({
    id: 'evt_kyc_5',
    type: 'identity.verification_session.verified',
    data: { object: {} },
  })

  const webhookCases = {
    verified: {
      headers: { 'Stripe-Signature': [sign(verifiedPayload)] },
      body: verifiedPayload,
    },
    requiresInput: {
      headers: { 'stripe-signature': sign(requiresInputPayload) },
      body: requiresInputPayload,
    },
    canceled: {
      headers: { 'stripe-signature': sign(canceledPayload) },
      body: canceledPayload,
    },
    rotatedSig: {
      headers: {
        'stripe-signature': `t=${nowSec},v1=deadbeef,v1=${createHmac('sha256', webhookSecret).update(`${nowSec}.${verifiedPayload}`).digest('hex')}`,
      },
      body: verifiedPayload,
    },
    missingSig: { headers: {}, body: verifiedPayload },
    malformedSig: { headers: { 'stripe-signature': 'not-valid' }, body: verifiedPayload },
    expiredSig: {
      headers: { 'stripe-signature': sign(verifiedPayload, nowSec - 400) },
      body: verifiedPayload,
    },
    wrongSig: {
      headers: { 'stripe-signature': sign(verifiedPayload, nowSec, 'whsec_wrong') },
      body: verifiedPayload,
    },
    invalidJson: { headers: { 'stripe-signature': sign('{bad') }, body: '{bad' },
    unsupportedType: {
      headers: { 'stripe-signature': sign(unsupportedPayload) },
      body: unsupportedPayload,
    },
    missingSessionId: {
      headers: { 'stripe-signature': sign(missingIdPayload) },
      body: missingIdPayload,
    },
  }

  const webhookResults = {}
  for (const [k, wc] of Object.entries(webhookCases)) {
    webhookResults[k] = await runCase(() => provider.processWebhook(wc.headers, wc.body))
  }

  // Also test direct verifyStripeSignature
  const directSigOk = await runCase(() => {
    verifyIdentitySignature(
      verifiedPayload,
      sign(verifiedPayload, nowSec),
      webhookSecret,
      300,
      nowSec * 1000,
    )
    return true
  })

  return {
    nowMs: nowSec * 1000,
    config: { secretKey, webhookSecret, apiBaseUrl: baseUrl },
    fixtures: fixturesCopy,
    requests,
    cases,
    webhookCases,
    webhookResults,
    directSigOk,
  }
}

async function runPaymentsRevenueCat() {
  const nowMs = Date.now()
  const futureIso = new Date(nowMs + 86400_000 * 30).toISOString()
  const graceIso = new Date(nowMs + 86400_000 * 5).toISOString()
  const pastIso = new Date(nowMs - 86400_000 * 5).toISOString()
  const purchaseIso = new Date(nowMs - 86400_000 * 10).toISOString()

  const baseUrl = 'https://api.revenuecat.test/v1'
  const apiKey = 'sk_rc_fixture'
  const webhookAuth = 'Bearer rc_secret_auth'
  const signingSecret = 'rc_hmac_secret'

  const requests = []
  const queue = [
    // 1. active entitlement match (numeric store_transaction_id)
    {
      status: 200,
      body: {
        subscriber: {
          original_app_user_id: 'orig_u1',
          entitlements: {
            pro: {
              product_identifier: 'com.app.pro.monthly',
              purchase_date: purchaseIso,
              expires_date: futureIso,
            },
          },
          subscriptions: {
            'com.app.pro.monthly': {
              expires_date: futureIso,
              purchase_date: purchaseIso,
              store_transaction_id: 1000000123,
              period_type: 'normal',
              is_sandbox: false,
            },
          },
        },
      },
    },
    // 2. product match with grace period + unsubscribed mid-period
    {
      status: 200,
      body: {
        subscriber: {
          original_app_user_id: 'orig_u2',
          entitlements: {
            plus: {
              product_identifier: 'com.app.plus.annual',
              purchase_date: purchaseIso,
              expires_date: pastIso,
            },
          },
          subscriptions: {
            'com.app.plus.annual': {
              expires_date: pastIso,
              grace_period_expires_date: graceIso,
              purchase_date: purchaseIso,
              unsubscribe_detected_at: purchaseIso,
              store_transaction_id: 'GPA.1234',
              period_type: 'trial',
            },
          },
        },
      },
    },
    // 3. refunded subscription (rejected)
    {
      status: 200,
      body: {
        subscriber: {
          original_app_user_id: 'orig_u3',
          subscriptions: {
            'com.app.pro.monthly': {
              expires_date: futureIso,
              purchase_date: purchaseIso,
              refunded_at: purchaseIso,
            },
          },
        },
      },
    },
    // 4. sandbox subscription (rejected by default)
    {
      status: 200,
      body: {
        subscriber: {
          original_app_user_id: 'orig_u4',
          subscriptions: {
            'com.app.pro.monthly': {
              expires_date: futureIso,
              purchase_date: purchaseIso,
              is_sandbox: true,
              store_transaction_id: 'sbx_1',
            },
          },
        },
      },
    },
    // 5. sandbox subscription (allowed when REVENUECAT_ALLOW_SANDBOX=true)
    {
      status: 200,
      body: {
        subscriber: {
          original_app_user_id: 'orig_u4',
          subscriptions: {
            'com.app.pro.monthly': {
              expires_date: futureIso,
              purchase_date: purchaseIso,
              is_sandbox: true,
              store_transaction_id: 'sbx_1',
            },
          },
        },
      },
    },
    // 6. API error 401
    {
      status: 401,
      body: { code: 7101, message: 'Invalid API key.' },
    },
    // 7. direct getSubscriber error 500
    {
      status: 500,
      body: { code: 5000, message: 'Server error' },
    },
  ]
  const fixturesCopy = queue.map((q) => ({ ...q }))
  globalThis.fetch = makeFakeFetch(queue, requests)

  const cases = {}
  delete process.env.REVENUECAT_SECRET_API_KEY
  process.env.REVENUECAT_BASE_URL = baseUrl
  delete process.env.REVENUECAT_ALLOW_SANDBOX
  cases.missingKey = await runCase(() => revenuecat.paymentProvider.verifyReceipt('u1', 'pro'))

  process.env.REVENUECAT_SECRET_API_KEY = apiKey
  cases.verifyEntitlement = await runCase(() =>
    revenuecat.paymentProvider.verifyReceipt('u1', 'pro'),
  )
  cases.verifyProductGrace = await runCase(() =>
    revenuecat.paymentProvider.verifyReceipt('u2', 'com.app.plus.annual'),
  )
  cases.verifyRefunded = await runCase(() =>
    revenuecat.paymentProvider.verifyReceipt('u3', 'com.app.pro.monthly'),
  )
  cases.verifySandboxRejected = await runCase(() =>
    revenuecat.paymentProvider.verifyReceipt('u4', 'com.app.pro.monthly'),
  )
  process.env.REVENUECAT_ALLOW_SANDBOX = 'true'
  cases.verifySandboxAllowed = await runCase(() =>
    revenuecat.paymentProvider.verifyReceipt('u4', 'com.app.pro.monthly'),
  )
  delete process.env.REVENUECAT_ALLOW_SANDBOX
  cases.verifyApiError = await runCase(() => revenuecat.paymentProvider.verifyReceipt('u5', 'pro'))
  cases.getSubscriberError = await runCase(() => revenuecat.getSubscriber('u5'))

  // Normalization cases
  const normInputs = {
    active: {
      expires_date: futureIso,
      purchase_date: purchaseIso,
      store_transaction_id: 99,
      period_type: 'normal',
    },
    trial: { expires_date: futureIso, purchase_date: purchaseIso, period_type: 'trial' },
    intro: { expires_date: futureIso, purchase_date: purchaseIso, period_type: 'intro' },
    pastDue: {
      expires_date: futureIso,
      purchase_date: purchaseIso,
      billing_issues_detected_at: purchaseIso,
    },
    paused: { expires_date: futureIso, purchase_date: purchaseIso, auto_resume_date: futureIso },
    expired: { expires_date: pastIso, purchase_date: purchaseIso },
    refunded: { expires_date: futureIso, purchase_date: purchaseIso, refunded_at: purchaseIso },
  }
  const normalized = {}
  for (const [k, sub] of Object.entries(normInputs)) {
    normalized[k] = revenuecat.normalizeSubscription('prod_' + k, sub)
  }

  // Webhook cases
  const nowSec = Math.floor(nowMs / 1000)
  const signRc = (body, ts = nowSec, sec = signingSecret) =>
    `t=${ts},v1=${createHmac('sha256', sec).update(`${ts}.${body}`).digest('hex')}`

  const events = {
    initial: JSON.stringify({
      api_version: '1.0',
      event: {
        type: 'INITIAL_PURCHASE',
        original_app_user_id: 'orig_u1',
        app_user_id: 'alias_u1',
        product_id: 'com.app.pro.monthly',
        entitlement_ids: ['pro'],
        expiration_at_ms: nowMs + 86400_000,
        period_type: 'TRIAL',
        environment: 'PRODUCTION',
      },
    }),
    cancelUnsub: JSON.stringify({
      api_version: '1.0',
      event: {
        type: 'CANCELLATION',
        cancel_reason: 'UNSUBSCRIBE',
        original_app_user_id: 'orig_u1',
        product_id: 'com.app.pro.monthly',
        expiration_at_ms: nowMs + 86400_000,
        environment: 'PRODUCTION',
      },
    }),
    cancelRefund: JSON.stringify({
      api_version: '1.0',
      event: {
        type: 'CANCELLATION',
        cancel_reason: 'CUSTOMER_SUPPORT',
        original_app_user_id: 'orig_u1',
        product_id: 'com.app.pro.monthly',
        expiration_at_ms: nowMs + 86400_000,
        environment: 'PRODUCTION',
      },
    }),
    expiration: JSON.stringify({
      api_version: '1.0',
      event: {
        type: 'EXPIRATION',
        app_user_id: 'u_exp',
        product_id: 'com.app.pro.monthly',
        expiration_at_ms: nowMs - 1000,
        environment: 'PRODUCTION',
      },
    }),
    paused: JSON.stringify({
      api_version: '1.0',
      event: {
        type: 'SUBSCRIPTION_PAUSED',
        original_app_user_id: 'orig_p',
        product_id: 'com.app.pro.monthly',
        expiration_at_ms: nowMs + 86400_000,
        environment: 'PRODUCTION',
      },
    }),
    billingIssue: JSON.stringify({
      api_version: '1.0',
      event: {
        type: 'BILLING_ISSUE',
        original_app_user_id: 'orig_b',
        product_id: 'com.app.pro.monthly',
        expiration_at_ms: nowMs + 86400_000,
        environment: 'PRODUCTION',
      },
    }),
    transfer: JSON.stringify({
      api_version: '1.0',
      event: { type: 'TRANSFER', environment: 'PRODUCTION' },
    }),
    testEvent: JSON.stringify({
      api_version: '1.0',
      event: { type: 'TEST', environment: 'SANDBOX' },
    }),
    sandbox: JSON.stringify({
      api_version: '1.0',
      event: {
        type: 'RENEWAL',
        original_app_user_id: 'sbx_u',
        product_id: 'com.app.pro.monthly',
        expiration_at_ms: nowMs + 86400_000,
        environment: 'SANDBOX',
      },
    }),
  }

  delete process.env.REVENUECAT_WEBHOOK_AUTHORIZATION
  delete process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET
  const webhookCases = {}
  webhookCases.unconfiguredAuth = await runCase(() =>
    revenuecat.authenticateWebhook(events.initial, {}, nowMs),
  )
  webhookCases.unconfiguredHandle = await runCase(() =>
    revenuecat.paymentProvider.handleWebhookEvent({ rawBody: events.initial, headers: {} }),
  )

  process.env.REVENUECAT_WEBHOOK_AUTHORIZATION = webhookAuth
  process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET = signingSecret
  const dualHeaders = (body, ts = nowSec, auth = webhookAuth, sec = signingSecret) => ({
    Authorization: auth,
    'X-RevenueCat-Webhook-Signature': signRc(body, ts, sec),
  })

  const webhookInputs = {
    initial: { rawBody: events.initial, headers: dualHeaders(events.initial) },
    cancelUnsub: { rawBody: events.cancelUnsub, headers: dualHeaders(events.cancelUnsub) },
    cancelRefund: { rawBody: events.cancelRefund, headers: dualHeaders(events.cancelRefund) },
    expiration: { rawBody: events.expiration, headers: dualHeaders(events.expiration) },
    paused: { rawBody: events.paused, headers: dualHeaders(events.paused) },
    billingIssue: { rawBody: events.billingIssue, headers: dualHeaders(events.billingIssue) },
    transfer: { rawBody: events.transfer, headers: dualHeaders(events.transfer) },
    testEvent: { rawBody: events.testEvent, headers: dualHeaders(events.testEvent) },
    sandboxBlocked: { rawBody: events.sandbox, headers: dualHeaders(events.sandbox) },
    badAuth: {
      rawBody: events.initial,
      headers: dualHeaders(events.initial, nowSec, 'Bearer wrong'),
    },
    badHmac: {
      rawBody: events.initial,
      headers: dualHeaders(events.initial, nowSec, webhookAuth, 'wrong_sec'),
    },
    expiredHmac: { rawBody: events.initial, headers: dualHeaders(events.initial, nowSec - 400) },
    missingHmac: { rawBody: events.initial, headers: { Authorization: webhookAuth } },
  }

  for (const [k, inp] of Object.entries(webhookInputs)) {
    webhookCases[k] = await runCase(() => revenuecat.paymentProvider.handleWebhookEvent(inp))
  }

  globalThis.fetch = origFetch
  delete process.env.REVENUECAT_SECRET_API_KEY
  delete process.env.REVENUECAT_BASE_URL
  delete process.env.REVENUECAT_ALLOW_SANDBOX
  delete process.env.REVENUECAT_WEBHOOK_AUTHORIZATION
  delete process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET

  return {
    nowMs,
    env: {
      REVENUECAT_SECRET_API_KEY: apiKey,
      REVENUECAT_BASE_URL: baseUrl,
      REVENUECAT_WEBHOOK_AUTHORIZATION: webhookAuth,
      REVENUECAT_WEBHOOK_SIGNING_SECRET: signingSecret,
    },
    fixtures: fixturesCopy,
    requests,
    cases,
    normInputs,
    normalized,
    webhookInputs,
    webhookCases,
  }
}

async function runPaymentsPayPal() {
  const nowMs = Date.now()
  const futureIso = new Date(nowMs + 86400_000 * 30).toISOString()
  const pastIso = new Date(nowMs - 86400_000 * 5).toISOString()
  const baseUrl = 'https://api-m.sandbox.paypal.test'
  const clientId = 'pp_client_id'
  const clientSecret = 'pp_client_secret'
  const webhookId = 'WH_ID_123'

  const requests = []
  const queue = [
    // OAuth token (cached across calls!)
    { status: 200, body: { access_token: 'pp_tok_1', expires_in: 3600 } },
    // 1. createProduct
    { status: 201, body: { id: 'PROD-1' } },
    // 2. createPlan
    { status: 201, body: { id: 'P-1' } },
    // 3. verifySubscription active I-SUB1: getSubscription + getPlan
    {
      status: 200,
      body: {
        id: 'I-SUB1',
        status: 'ACTIVE',
        plan_id: 'P-1',
        custom_id: 'u_pp1',
        create_time: '2026-01-01T00:00:00.000Z',
        subscriber: { payer_id: 'PAYER1' },
        billing_info: { next_billing_time: futureIso },
      },
    },
    { status: 200, body: { id: 'P-1', product_id: 'PROD-1' } },
    // 4. verifySubscription APPROVED (rejected) -> getSubscription + getPlan
    {
      status: 200,
      body: {
        id: 'I-SUB2',
        status: 'APPROVED',
        plan_id: 'P-1',
        billing_info: { next_billing_time: futureIso },
      },
    },
    { status: 200, body: { id: 'P-1', product_id: 'PROD-1' } },
    // 5. verifySubscription expired next_billing_time -> getSubscription + getPlan
    {
      status: 200,
      body: {
        id: 'I-SUB3',
        status: 'ACTIVE',
        plan_id: 'P-1',
        billing_info: { next_billing_time: pastIso },
      },
    },
    { status: 200, body: { id: 'P-1', product_id: 'PROD-1' } },
    // 6. verifySubscription one-time APPROVED order -> getOrder + captureOrder
    { status: 200, body: { id: 'ORD-1', status: 'APPROVED' } },
    {
      status: 200,
      body: {
        id: 'ORD-1',
        status: 'COMPLETED',
        payer: { payer_id: 'PAYER2' },
        purchase_units: [
          {
            reference_id: 'one_time_pro',
            custom_id: 'u_pp2',
            payments: { captures: [{ id: 'CAP-1', status: 'COMPLETED' }] },
          },
        ],
      },
    },
    // 7. verifySubscription one-time CREATED order (rejected)
    { status: 200, body: { id: 'ORD-2', status: 'CREATED' } },
    // 8. createOrder
    {
      status: 201,
      body: {
        id: 'ORD-3',
        status: 'CREATED',
        links: [{ rel: 'approve', href: 'https://paypal.example/checkout?token=ORD-3' }],
      },
    },
    // 9. webhook BILLING.SUBSCRIPTION.ACTIVATED -> verify + getPlan
    { status: 200, body: { verification_status: 'SUCCESS' } },
    { status: 200, body: { id: 'P-1', product_id: 'PROD-1' } },
    // 10. webhook PAYMENT.SALE.COMPLETED -> verify + getSubscription + getPlan
    { status: 200, body: { verification_status: 'SUCCESS' } },
    {
      status: 200,
      body: {
        id: 'I-SUB1',
        status: 'ACTIVE',
        plan_id: 'P-1',
        subscriber: { payer_id: 'PAYER1' },
        billing_info: { next_billing_time: futureIso },
      },
    },
    { status: 200, body: { id: 'P-1', product_id: 'PROD-1' } },
    // 11. webhook FAILURE
    { status: 200, body: { verification_status: 'FAILURE' } },
    // 12. updateSubscription (new -> creates subscription)
    {
      status: 201,
      body: {
        id: 'I-NEW1',
        status: 'APPROVAL_PENDING',
        plan_id: 'P-2',
        links: [{ rel: 'approve', href: 'https://paypal.example/approve/I-NEW1' }],
      },
    },
    // 13. updateSubscription (existing -> revise with approve link)
    {
      status: 200,
      body: {
        id: 'I-SUB1',
        status: 'ACTIVE',
        plan_id: 'P-3',
        links: [{ rel: 'approve', href: 'https://paypal.example/revise/I-SUB1' }],
      },
    },
    // 14. updateSubscription (existing -> revise without approve link)
    {
      status: 200,
      body: {
        id: 'I-SUB1',
        status: 'ACTIVE',
        plan_id: 'P-3',
        billing_info: { next_billing_time: futureIso },
      },
    },
    // 15. cancelSubscription -> 204
    { status: 204, rawBody: '' },
    // 16. PayPalApiError app dialect
    {
      status: 404,
      body: { name: 'RESOURCE_NOT_FOUND', message: 'No such subscription', debug_id: 'dbg_1' },
    },
  ]

  const fixturesCopy = queue.map((q) => ({ ...q }))
  globalThis.fetch = makeFakeFetch(queue, requests)

  const cases = {}
  delete process.env.PAYPAL_CLIENT_ID
  delete process.env.PAYPAL_CLIENT_SECRET
  delete process.env.PAYPAL_WEBHOOK_ID
  process.env.PAYPAL_BASE_URL = baseUrl
  process.env.APP_ORIGIN = 'https://app.example'
  delete process.env.PAYMENTS_PLAN_UPDATED_PATH
  delete process.env.PAYMENTS_CHECKOUT_CANCEL_PATH

  cases.missingClientId = await runCase(() => paypal.paymentProvider.verifySubscription('I-SUB1'))
  process.env.PAYPAL_CLIENT_ID = clientId
  cases.missingClientSecret = await runCase(() =>
    paypal.paymentProvider.verifySubscription('I-SUB1'),
  )
  process.env.PAYPAL_CLIENT_SECRET = clientSecret

  cases.createProduct = await runCase(() =>
    paypal.createProduct({ name: 'Pro App', description: 'Great app', type: 'SERVICE' }),
  )
  cases.createPlan = await runCase(() =>
    paypal.createPlan({
      productId: 'PROD-1',
      name: 'Pro Monthly',
      interval: 'MONTH',
      price: '12.00',
    }),
  )
  cases.verifyActiveSub = await runCase(() => paypal.paymentProvider.verifySubscription('I-SUB1'))
  cases.verifyApprovedSub = await runCase(() => paypal.paymentProvider.verifySubscription('I-SUB2'))
  cases.verifyExpiredSub = await runCase(() => paypal.paymentProvider.verifySubscription('I-SUB3'))
  cases.verifyApprovedOrder = await runCase(() =>
    paypal.paymentProvider.verifySubscription('ORD-1'),
  )
  cases.verifyCreatedOrder = await runCase(() => paypal.paymentProvider.verifySubscription('ORD-2'))
  cases.createOrder = await runCase(() =>
    paypal.createOrder({
      amount: '49.00',
      currency: 'USD',
      referenceId: 'one_time_pro',
      returnUrl: 'https://app.example/ok',
      cancelUrl: 'https://app.example/cancel',
      customId: 'u_pp2',
      idempotencyKey: 'ord-idem-1',
    }),
  )

  const ppHeaders = {
    'PayPal-Transmission-Id': 'tx-1',
    'PayPal-Transmission-Time': '2026-01-01T00:00:00Z',
    'PayPal-Transmission-Sig': 'sig-1',
    'PayPal-Cert-Url': 'https://api.paypal.com/cert.pem',
    'PayPal-Auth-Algo': 'SHA256withRSA',
  }
  const whActivated = {
    id: 'WH-1',
    event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
    resource: {
      id: 'I-SUB1',
      status: 'ACTIVE',
      plan_id: 'P-1',
      subscriber: { payer_id: 'PAYER1' },
      billing_info: { next_billing_time: futureIso },
    },
  }
  const whSale = {
    id: 'WH-2',
    event_type: 'PAYMENT.SALE.COMPLETED',
    resource: { id: 'SALE-1', billing_agreement_id: 'I-SUB1' },
  }

  cases.webhookMissingId = await runCase(() =>
    paypal.verifyWebhookSignature({
      authAlgo: 'SHA256withRSA',
      certUrl: 'https://api.paypal.com/cert.pem',
      transmissionId: 'tx-1',
      transmissionSig: 'sig-1',
      transmissionTime: '2026-01-01T00:00:00Z',
      webhookEvent: whActivated,
    }),
  )
  process.env.PAYPAL_WEBHOOK_ID = webhookId
  cases.webhookActivated = await runCase(() =>
    paypal.paymentProvider.handleWebhookEvent({
      rawBody: JSON.stringify(whActivated),
      headers: ppHeaders,
    }),
  )
  cases.webhookSale = await runCase(() =>
    paypal.paymentProvider.handleWebhookEvent({
      rawBody: JSON.stringify(whSale),
      headers: ppHeaders,
    }),
  )
  cases.webhookFailure = await runCase(() =>
    paypal.paymentProvider.handleWebhookEvent({
      rawBody: JSON.stringify(whActivated),
      headers: ppHeaders,
    }),
  )
  cases.webhookMissingHeaders = await runCase(() =>
    paypal.paymentProvider.handleWebhookEvent({
      rawBody: JSON.stringify(whActivated),
      headers: {},
    }),
  )

  // updateSubscription & cancelSubscription with paymentRecords bond
  let storedRecord = null
  bond('paymentRecords', {
    findByUserId: async () => storedRecord,
  })
  cases.updateNew = await runCase(() =>
    paypal.paymentProvider.updateSubscription({
      userId: 'u_new',
      newProductId: 'P-2',
      quantity: 3,
    }),
  )
  storedRecord = { data: { subscriptionId: 'I-SUB1' } }
  cases.updateReviseApprove = await runCase(() =>
    paypal.paymentProvider.updateSubscription({ userId: 'u_existing', newProductId: 'P-3' }),
  )
  cases.updateReviseImmediate = await runCase(() =>
    paypal.paymentProvider.updateSubscription({ userId: 'u_existing', newProductId: 'P-3' }),
  )
  cases.cancelExisting = await runCase(() =>
    paypal.paymentProvider.cancelSubscription({ userId: 'u_existing' }),
  )
  storedRecord = null
  cases.cancelMissing = await runCase(() =>
    paypal.paymentProvider.cancelSubscription({ userId: 'u_missing' }),
  )
  cases.apiError = await runCase(() => paypal.getSubscription('I-MISSING'))

  unbond('paymentRecords')
  globalThis.fetch = origFetch
  delete process.env.PAYPAL_CLIENT_ID
  delete process.env.PAYPAL_CLIENT_SECRET
  delete process.env.PAYPAL_BASE_URL
  delete process.env.PAYPAL_WEBHOOK_ID
  delete process.env.APP_ORIGIN

  return {
    nowMs,
    futureIso,
    env: {
      PAYPAL_CLIENT_ID: clientId,
      PAYPAL_CLIENT_SECRET: clientSecret,
      PAYPAL_BASE_URL: baseUrl,
      PAYPAL_WEBHOOK_ID: webhookId,
      APP_ORIGIN: 'https://app.example',
    },
    fixtures: fixturesCopy,
    requests,
    cases,
    ppHeaders,
    whActivated,
    whSale,
  }
}

async function runPaymentsGoogle() {
  const nowMs = Date.now()
  const futureIso = new Date(nowMs + 86400_000 * 30).toISOString()
  const pastIso = new Date(nowMs - 86400_000 * 5).toISOString()
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const serviceKey = JSON.stringify({
    client_email: 'play-test@example.iam.gserviceaccount.com',
    private_key: privateKey,
  })
  const packageName = 'com.example.app'

  const requests = []
  const queue = []
  const fixtures = []
  const pushWithToken = (apiFixture) => {
    // Node's getPublisher creates a fresh JWT client on each call, so each call requests an OAuth token.
    // We record only non-token API fixtures separately too, while PHP caches tokens.
    queue.push({
      status: 200,
      body: { access_token: 'g_tok', expires_in: 3600, token_type: 'Bearer' },
    })
    queue.push(apiFixture)
    fixtures.push(apiFixture)
  }

  // 1. verifyPurchase active unacknowledged -> subscriptionsv2.get + subscriptions.acknowledge
  pushWithToken({
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
      startTime: '2026-01-01T00:00:00Z',
      lineItems: [
        {
          productId: 'pro_monthly',
          expiryTime: futureIso,
          latestSuccessfulOrderId: 'GPA.1000-0001',
          autoRenewingPlan: { autoRenewEnabled: true },
        },
      ],
    },
  })
  pushWithToken({ status: 200, body: {} })

  // 2. verifyPurchase already acknowledged (no acknowledge call)
  pushWithToken({
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
      lineItems: [
        {
          productId: 'pro_monthly',
          expiryTime: futureIso,
          latestSuccessfulOrderId: 'GPA.1000-0002',
          autoRenewingPlan: { autoRenewEnabled: false },
        },
      ],
    },
  })

  // 3. verifyPurchase expired -> null
  pushWithToken({
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [
        {
          productId: 'pro_monthly',
          expiryTime: pastIso,
          latestSuccessfulOrderId: 'GPA.1000-0003',
        },
      ],
    },
  })

  // 4. verifyPurchase on hold -> null
  pushWithToken({
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD',
      lineItems: [
        {
          productId: 'pro_monthly',
          expiryTime: futureIso,
          latestSuccessfulOrderId: 'GPA.1000-0004',
        },
      ],
    },
  })

  // 5. parseNotification subscription RENEWED (type 2) -> subscriptionsv2.get
  pushWithToken({
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [
        {
          productId: 'pro_monthly',
          expiryTime: futureIso,
          latestSuccessfulOrderId: 'GPA.2000-0001',
          autoRenewingPlan: { autoRenewEnabled: true },
        },
      ],
    },
  })

  // 6. parseNotification subscription EXPIRED (type 13) -> subscriptionsv2.get
  pushWithToken({
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED',
      lineItems: [
        {
          productId: 'pro_monthly',
          expiryTime: pastIso,
          latestSuccessfulOrderId: 'GPA.2000-0002',
        },
      ],
    },
  })

  // 7. parseNotification subscription forged RENEWED on expired sub -> rejected (null)
  pushWithToken({
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED',
      lineItems: [
        {
          productId: 'pro_monthly',
          expiryTime: pastIso,
          latestSuccessfulOrderId: 'GPA.2000-0003',
        },
      ],
    },
  })

  // 8. parseNotification one-time product PURCHASED -> products.get + products.acknowledge
  pushWithToken({
    status: 200,
    body: {
      orderId: 'GPA.3000-0001',
      purchaseState: 0,
      acknowledgementState: 0,
    },
  })
  pushWithToken({ status: 200, body: {} })

  const origAdapter = Gaxios.prototype._defaultAdapter
  Gaxios.prototype._defaultAdapter = async function (opts) {
    const hdrs = {}
    if (opts.headers instanceof Headers) {
      opts.headers.forEach((v, k) => {
        hdrs[k.toLowerCase()] = v
      })
    } else if (opts.headers && typeof opts.headers === 'object') {
      for (const [k, v] of Object.entries(opts.headers)) {
        hdrs[k.toLowerCase()] = String(v)
      }
    }
    requests.push({
      method: (opts.method || 'GET').toUpperCase(),
      url: String(opts.url),
      headers: hdrs,
      body: opts.body !== undefined && opts.body !== null ? String(opts.body) : '',
    })
    const next = queue.shift()
    if (!next) {
      throw new Error(`No queued gaxios fixture for ${opts.method || 'GET'} ${opts.url}`)
    }
    const status = next.status ?? 200
    const rawBody = JSON.stringify(next.body ?? {})
    const res = new Response(rawBody, {
      status,
      headers: { 'content-type': 'application/json' },
    })
    return Object.assign(res, { config: opts, data: next.body ?? {} })
  }

  const cases = {}
  delete process.env.GOOGLE_API_SERVICE_KEY_OBJECT
  delete process.env.GOOGLE_PLAY_PACKAGE_NAME
  cases.missingServiceKey = await runCase(() =>
    google.paymentProvider.verifyPurchase('tok_1', 'pro_monthly'),
  )
  process.env.GOOGLE_API_SERVICE_KEY_OBJECT = 'not-json'
  process.env.GOOGLE_PLAY_PACKAGE_NAME = packageName
  cases.invalidServiceKey = await runCase(() => google.verifySubscription('pro_monthly', 'tok_1'))

  process.env.GOOGLE_API_SERVICE_KEY_OBJECT = serviceKey
  delete process.env.GOOGLE_PLAY_PACKAGE_NAME
  cases.missingPackageName = await runCase(() =>
    google.paymentProvider.verifyPurchase('tok_1', 'pro_monthly'),
  )

  process.env.GOOGLE_PLAY_PACKAGE_NAME = packageName
  cases.verifyActiveAck = await runCase(() =>
    google.paymentProvider.verifyPurchase('tok_active_1', 'pro_monthly'),
  )
  cases.verifyGraceAcked = await runCase(() =>
    google.paymentProvider.verifyPurchase('tok_grace_2', 'pro_monthly'),
  )
  cases.verifyExpired = await runCase(() =>
    google.paymentProvider.verifyPurchase('tok_exp_3', 'pro_monthly'),
  )
  cases.verifyOnHold = await runCase(() =>
    google.paymentProvider.verifyPurchase('tok_hold_4', 'pro_monthly'),
  )

  const wrapRtdn = (obj) => ({
    message: { data: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') },
  })
  const rtdnBodies = {
    testNotification: wrapRtdn({ packageName, testNotification: { version: '1.0' } }),
    wrongPackage: wrapRtdn({
      packageName: 'com.other.app',
      voidedPurchaseNotification: { orderId: 'GPA.9', purchaseToken: 't9' },
    }),
    voided: wrapRtdn({
      packageName,
      voidedPurchaseNotification: { orderId: 'GPA.9001', purchaseToken: 'tok_v', productType: 1 },
    }),
    subRenewed: wrapRtdn({
      packageName,
      subscriptionNotification: {
        notificationType: 2,
        purchaseToken: 'tok_sub_r',
        subscriptionId: 'pro_monthly',
      },
    }),
    subExpired: wrapRtdn({
      packageName,
      subscriptionNotification: {
        notificationType: 13,
        purchaseToken: 'tok_sub_e',
        subscriptionId: 'pro_monthly',
      },
    }),
    subForgedRenew: wrapRtdn({
      packageName,
      subscriptionNotification: {
        notificationType: 2,
        purchaseToken: 'tok_sub_f',
        subscriptionId: 'pro_monthly',
      },
    }),
    oneTimePurchased: wrapRtdn({
      packageName,
      oneTimeProductNotification: {
        version: '1.0',
        notificationType: 1,
        purchaseToken: 'tok_otp_1',
        sku: 'coins_500',
      },
    }),
    malformed: {
      message: { data: Buffer.from('{"subscriptionNotification":"bad"}').toString('base64') },
    },
  }

  const rtdnResults = {}
  for (const [k, b] of Object.entries(rtdnBodies)) {
    rtdnResults[k] = await runCase(() => google.paymentProvider.parseNotification(b))
  }

  const normInput = {
    subscriptionState: 'SUBSCRIPTION_STATE_CANCELED',
    startTime: '2026-01-01T00:00:00.000Z',
    canceledStateContext: { userInitiatedCancellation: { cancelTime: '2026-01-10T00:00:00.000Z' } },
    lineItems: [
      {
        productId: 'pro_monthly',
        expiryTime: futureIso,
        latestSuccessfulOrderId: 'GPA.NORM-1',
        autoRenewingPlan: { autoRenewEnabled: false },
      },
    ],
  }
  const normalized = google.normalizeSubscription(normInput, 'pro_monthly')

  const apiRequests = requests.filter((r) => r.url.includes('androidpublisher.googleapis.com'))

  Gaxios.prototype._defaultAdapter = origAdapter
  delete process.env.GOOGLE_API_SERVICE_KEY_OBJECT
  delete process.env.GOOGLE_PLAY_PACKAGE_NAME

  return {
    nowMs,
    env: { GOOGLE_API_SERVICE_KEY_OBJECT: serviceKey, GOOGLE_PLAY_PACKAGE_NAME: packageName },
    fixtures,
    apiRequests,
    cases,
    rtdnBodies,
    rtdnResults,
    normInput,
    normalized,
  }
}

function buildAppleTestPki() {
  const dir = mkdtempSync(join(tmpdir(), 'mol-apple-php-pki-'))
  try {
    const ossl = (...args) => execFileSync('openssl', args, { stdio: 'pipe', cwd: dir })
    for (const name of ['root', 'untrusted', 'int', 'leaf', 'badleaf']) {
      ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`)
    }
    const mkRoot = (key, cn, out) =>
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
    mkRoot('root', 'Test Root CA', 'root.pem')
    mkRoot('untrusted', 'Untrusted Root CA', 'untrusted.pem')

    ossl('req', '-new', '-key', 'int.key', '-subj', '/CN=Test Int/O=Test/C=US', '-out', 'int.csr')
    writeFileSync(
      join(dir, 'int.cnf'),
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
      '-days',
      '1825',
      '-sha256',
      '-extfile',
      'int.cnf',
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
      join(dir, 'leaf.cnf'),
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
      '-days',
      '365',
      '-sha256',
      '-extfile',
      'leaf.cnf',
      '-out',
      'leaf.pem',
    )

    ossl(
      'req',
      '-new',
      '-key',
      'badleaf.key',
      '-subj',
      '/CN=Bad Leaf/O=Test/C=US',
      '-out',
      'badleaf.csr',
    )
    writeFileSync(
      join(dir, 'badleaf.cnf'),
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n',
    )
    ossl(
      'x509',
      '-req',
      '-in',
      'badleaf.csr',
      '-CA',
      'int.pem',
      '-CAkey',
      'int.key',
      '-CAcreateserial',
      '-days',
      '365',
      '-sha256',
      '-extfile',
      'badleaf.cnf',
      '-out',
      'badleaf.pem',
    )

    const pemToDerB64 = (f) =>
      readFileSync(join(dir, f), 'utf8')
        .replace(/-----[A-Z ]+-----/g, '')
        .replace(/\s+/g, '')

    const leafKeyPem = readFileSync(join(dir, 'leaf.key'), 'utf8')
    const badLeafKeyPem = readFileSync(join(dir, 'badleaf.key'), 'utf8')
    const rootB64 = pemToDerB64('root.pem')
    const untrustedRootB64 = pemToDerB64('untrusted.pem')
    const intB64 = pemToDerB64('int.pem')
    const leafB64 = pemToDerB64('leaf.pem')
    const badLeafB64 = pemToDerB64('badleaf.pem')

    const signJws = (
      payload,
      { chain = [leafB64, intB64, rootB64], keyPem = leafKeyPem, alg = 'ES256' } = {},
    ) => {
      const h = Buffer.from(JSON.stringify({ alg, x5c: chain })).toString('base64url')
      const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
      const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`), {
        key: keyPem,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url')
      return `${h}.${p}.${sig}`
    }

    return {
      rootB64,
      untrustedRootB64,
      intB64,
      leafB64,
      badLeafB64,
      leafKeyPem,
      badLeafKeyPem,
      signJws,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function runPaymentsApple() {
  const pki = buildAppleTestPki()
  const nowMs = Date.now() + 2000
  const futureMs = String(nowMs + 86400_000 * 30)
  const pastMs = String(nowMs - 86400_000 * 5)
  const purchaseMs = String(nowMs - 86400_000 * 10)
  const bundleId = 'com.example.ios'
  const sharedSecret = 'apple_shared_secret_fixture'

  const requests = []
  const queue = [
    // 1. active receipt
    {
      status: 0,
      environment: 'Production',
      receipt: { bundle_id: bundleId },
      latest_receipt_info: [
        {
          product_id: 'com.app.pro',
          transaction_id: 't1',
          original_transaction_id: 'ot1',
          purchase_date_ms: purchaseMs,
          expires_date_ms: futureMs,
          is_trial_period: 'false',
        },
      ],
      pending_renewal_info: [{ original_transaction_id: 'ot1', auto_renew_status: '0' }],
    },
    // 2. refunded receipt -> rejected
    {
      status: 0,
      environment: 'Production',
      receipt: { bundle_id: bundleId },
      latest_receipt_info: [
        {
          product_id: 'com.app.pro',
          transaction_id: 't2',
          original_transaction_id: 'ot2',
          purchase_date_ms: purchaseMs,
          expires_date_ms: futureMs,
          cancellation_date_ms: purchaseMs,
        },
      ],
    },
    // 3. sandbox 21007 rejected by default
    { status: 21007 },
    // 4. sandbox 21007 -> retry against sandbox when allowed
    { status: 21007 },
    {
      status: 0,
      environment: 'Sandbox',
      receipt: { bundle_id: bundleId },
      latest_receipt_info: [
        {
          product_id: 'com.app.pro',
          transaction_id: 't3',
          original_transaction_id: 'ot3',
          purchase_date_ms: purchaseMs,
          expires_date_ms: futureMs,
        },
      ],
      pending_renewal_info: [{ original_transaction_id: 'ot3', auto_renew_status: '1' }],
    },
    // 5. wrong bundle_id -> rejected
    {
      status: 0,
      environment: 'Production',
      receipt: { bundle_id: 'com.evil.app' },
      latest_receipt_info: [
        {
          product_id: 'com.app.pro',
          original_transaction_id: 'ot4',
          expires_date_ms: futureMs,
        },
      ],
    },
    // 6. v1 notification DID_RENEW -> re-verifies embedded receipt
    {
      status: 0,
      environment: 'Production',
      receipt: { bundle_id: bundleId },
      latest_receipt_info: [
        {
          product_id: 'com.app.pro',
          original_transaction_id: 'ot_v1',
          expires_date_ms: futureMs,
        },
      ],
      pending_renewal_info: [{ original_transaction_id: 'ot_v1', auto_renew_status: '1' }],
    },
    // 7. v1 notification REFUND on uncanceled receipt -> rejected
    {
      status: 0,
      environment: 'Production',
      receipt: { bundle_id: bundleId },
      latest_receipt_info: [
        {
          product_id: 'com.app.pro',
          original_transaction_id: 'ot_v1b',
          expires_date_ms: futureMs,
        },
      ],
    },
  ]

  const fixturesCopy = queue.map((q) => ({ ...q }))
  setHttpClient({
    post: async (url, data) => {
      requests.push({ method: 'POST', url, body: data })
      const next = queue.shift()
      if (!next) throw new Error('No Apple HTTP fixture left for ' + url)
      return { status: 200, statusText: 'OK', headers: {}, data: next }
    },
    get: async () => {
      throw new Error('unexpected GET')
    },
    put: async () => {
      throw new Error('unexpected PUT')
    },
    patch: async () => {
      throw new Error('unexpected PATCH')
    },
    delete: async () => {
      throw new Error('unexpected DELETE')
    },
    request: async () => {
      throw new Error('unexpected request')
    },
  })

  const cases = {}
  delete process.env.APPLE_SHARED_SECRET
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS
  process.env.APPLE_IAP_BUNDLE_ID = bundleId
  cases.missingSecret = await runCase(() =>
    apple.paymentProvider.verifyReceipt('rcpt', 'com.app.pro'),
  )

  process.env.APPLE_SHARED_SECRET = sharedSecret
  cases.verifyActive = await runCase(() =>
    apple.paymentProvider.verifyReceipt('rcpt_1', 'com.app.pro'),
  )
  cases.verifyRefunded = await runCase(() =>
    apple.paymentProvider.verifyReceipt('rcpt_2', 'com.app.pro'),
  )
  cases.verifySandboxBlocked = await runCase(() =>
    apple.paymentProvider.verifyReceipt('rcpt_3', 'com.app.pro'),
  )
  process.env.APPLE_ALLOW_SANDBOX_RECEIPTS = 'true'
  cases.verifySandboxAllowed = await runCase(() =>
    apple.paymentProvider.verifyReceipt('rcpt_4', 'com.app.pro'),
  )
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS
  cases.verifyWrongBundle = await runCase(() =>
    apple.paymentProvider.verifyReceipt('rcpt_5', 'com.app.pro'),
  )
  cases.v1Renew = await runCase(() =>
    apple.paymentProvider.parseNotification({
      notification_type: 'DID_RENEW',
      unified_receipt: { latest_receipt: 'rcpt_v1' },
    }),
  )
  cases.v1ForgedRefund = await runCase(() =>
    apple.paymentProvider.parseNotification({
      notification_type: 'REFUND',
      latest_receipt: 'rcpt_v1b',
    }),
  )
  cases.v1Test = await runCase(() =>
    apple.paymentProvider.parseNotification({ notification_type: 'TEST' }),
  )

  // Real JWS x5c V2 Notification contract tests!
  const rootDer = Buffer.from(pki.rootB64, 'base64')
  const untrustedDer = Buffer.from(pki.untrustedRootB64, 'base64')

  const validTx = pki.signJws({
    originalTransactionId: 'orig_v2_1',
    productId: 'com.app.pro',
    expiresDate: nowMs + 86400_000 * 30,
    bundleId,
    environment: 'Production',
  })
  const validRenewal = pki.signJws({
    originalTransactionId: 'orig_v2_1',
    environment: 'Production',
    autoRenewStatus: 1,
  })
  const validV2Payload = pki.signJws({
    notificationType: 'DID_RENEW',
    data: {
      bundleId,
      environment: 'Production',
      signedTransactionInfo: validTx,
      signedRenewalInfo: validRenewal,
    },
  })
  const sandboxTx = pki.signJws({
    originalTransactionId: 'orig_v2_sbx',
    productId: 'com.app.pro',
    expiresDate: nowMs + 86400_000,
    bundleId,
    environment: 'Sandbox',
  })
  const sandboxV2Payload = pki.signJws({
    notificationType: 'SUBSCRIBED',
    data: { bundleId, environment: 'Sandbox', signedTransactionInfo: sandboxTx },
  })
  const badAlgV2 = pki.signJws(
    {
      notificationType: 'DID_RENEW',
      data: { bundleId, environment: 'Production', signedTransactionInfo: validTx },
    },
    { alg: 'HS256' },
  )
  const missingOidV2 = pki.signJws(
    {
      notificationType: 'DID_RENEW',
      data: { bundleId, environment: 'Production', signedTransactionInfo: validTx },
    },
    { chain: [pki.badLeafB64, pki.intB64, pki.rootB64], keyPem: pki.badLeafKeyPem },
  )
  const testV2 = pki.signJws({ notificationType: 'TEST' })
  const tamperedV2 = validV2Payload.slice(0, -4) + 'AAAA'

  const v2Cases = {
    validRenew: { jws: validV2Payload, rootB64: pki.rootB64 },
    untrustedRoot: { jws: validV2Payload, rootB64: pki.untrustedRootB64 },
    sandboxBlocked: { jws: sandboxV2Payload, rootB64: pki.rootB64 },
    badAlg: { jws: badAlgV2, rootB64: pki.rootB64 },
    missingOid: { jws: missingOidV2, rootB64: pki.rootB64 },
    tampered: { jws: tamperedV2, rootB64: pki.rootB64 },
    testNotification: { jws: testV2, rootB64: pki.rootB64 },
  }
  const v2Results = {}
  for (const [k, vc] of Object.entries(v2Cases)) {
    v2Results[k] = apple.parseV2Notification(vc.jws, Buffer.from(vc.rootB64, 'base64'))
  }

  const statuses = [21000, 21004, 21007, 99999].map((s) => [s, apple.describeAppleStatus(s)])
  const normSub = {
    product_id: 'com.app.pro',
    original_transaction_id: 'ot1',
    purchase_date_ms: purchaseMs,
    expires_date_ms: futureMs,
    is_trial_period: 'true',
  }
  const normalized = apple.normalizeSubscription(normSub, {
    status: 0,
    pending_renewal_info: [{ original_transaction_id: 'ot1', auto_renew_status: '0' }],
  })

  delete process.env.APPLE_SHARED_SECRET
  delete process.env.APPLE_IAP_BUNDLE_ID
  delete process.env.APPLE_ALLOW_SANDBOX_RECEIPTS

  return {
    nowMs,
    env: { APPLE_SHARED_SECRET: sharedSecret, APPLE_IAP_BUNDLE_ID: bundleId },
    fixtures: fixturesCopy,
    requests,
    cases,
    v2Cases,
    v2Results,
    statuses,
    normSub,
    normalized,
  }
}

async function runPaymentsStripe() {
  const nowMs = Date.now()
  const futureSec = Math.floor(nowMs / 1000) + 86400 * 30
  const pastSec = Math.floor(nowMs / 1000) - 86400 * 5
  const secretKey = 'sk_test_stripe_fixture'
  const webhookSecret = 'whsec_stripe_fixture'
  const connectSecret = 'whsec_connect_fixture'

  const requests = []
  const queue = []
  const mockStripe = (_method, _pathPattern, status, body) => {
    queue.push({ status, body })
  }

  const activeSubObj = {
    id: 'sub_1',
    status: 'active',
    customer: 'cus_1',
    cancel_at_period_end: false,
    canceled_at: null,
    items: {
      data: [
        {
          id: 'si_1',
          quantity: 2,
          current_period_start: futureSec - 86400 * 30,
          current_period_end: futureSec,
          price: { id: 'price_pro', product: 'prod_pro' },
        },
      ],
    },
  }

  // 1. verifySubscription(cs_1) -> GET checkout session + GET subscription
  mockStripe('GET', /^\/v1\/checkout\/sessions\/cs_1$/, 200, {
    id: 'cs_1',
    url: 'https://checkout.stripe.com/cs_1',
    subscription: 'sub_1',
  })
  mockStripe('GET', /^\/v1\/subscriptions\/sub_1\?/, 200, activeSubObj)

  // 2. verifySubscription(sub_past_due) -> rejected
  mockStripe('GET', /^\/v1\/subscriptions\/sub_past_due\?/, 200, {
    ...activeSubObj,
    id: 'sub_past_due',
    status: 'past_due',
  })

  // 3. verifySubscription(sub_expired) -> rejected
  mockStripe('GET', /^\/v1\/subscriptions\/sub_expired\?/, 200, {
    ...activeSubObj,
    id: 'sub_expired',
    items: {
      data: [{ ...activeSubObj.items.data[0], current_period_end: pastSec }],
    },
  })

  // 4. updateSubscription (new -> creates checkout session)
  mockStripe('POST', /^\/v1\/checkout\/sessions$/, 200, {
    id: 'cs_new',
    url: 'https://checkout.stripe.com/cs_new',
  })

  // 5. updateSubscription (existing active -> GET sub + POST update)
  mockStripe('GET', /^\/v1\/subscriptions\/sub_1\?/, 200, activeSubObj)
  mockStripe('POST', /^\/v1\/subscriptions\/sub_1$/, 200, {
    ...activeSubObj,
    items: {
      data: [
        {
          ...activeSubObj.items.data[0],
          quantity: 5,
          price: { id: 'price_team', product: 'prod_team' },
        },
      ],
    },
  })

  // 6. updateSubscription (existing past_due -> refused, no POST)
  mockStripe('GET', /^\/v1\/subscriptions\/sub_pd\?/, 200, {
    ...activeSubObj,
    id: 'sub_pd',
    status: 'past_due',
  })

  // 7. cancelSubscription -> GET sub + POST update cancel_at_period_end=true
  mockStripe('GET', /^\/v1\/subscriptions\/sub_1\?/, 200, activeSubObj)
  mockStripe('POST', /^\/v1\/subscriptions\/sub_1$/, 200, {
    ...activeSubObj,
    cancel_at_period_end: true,
  })

  // 8. createPortalSession -> POST billing_portal/sessions
  mockStripe('POST', /^\/v1\/billing_portal\/sessions$/, 200, {
    id: 'bps_1',
    url: 'https://billing.stripe.com/bps_1',
  })

  // 9. createSetupIntent (without customerId -> creates customer + setupIntent)
  mockStripe('POST', /^\/v1\/customers$/, 200, { id: 'cus_new' })
  mockStripe('POST', /^\/v1\/setup_intents$/, 200, { id: 'seti_1', client_secret: 'seti_1_secret' })

  // 10. getPaymentMethod + detachPaymentMethod
  mockStripe('GET', /^\/v1\/payment_methods\/pm_1$/, 200, {
    id: 'pm_1',
    customer: 'cus_1',
    card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 },
  })
  mockStripe('POST', /^\/v1\/payment_methods\/pm_1\/detach$/, 200, { id: 'pm_1' })

  // 11. reportUsageOverage
  mockStripe('POST', /^\/v1\/invoiceitems$/, 200, { id: 'ii_1', amount: 450 })

  // 12. chargeOffSession (resolves default PM -> succeeded)
  mockStripe('GET', /^\/v1\/customers\/cus_1$/, 200, {
    id: 'cus_1',
    invoice_settings: { default_payment_method: 'pm_1' },
  })
  mockStripe('POST', /^\/v1\/payment_intents$/, 200, {
    id: 'pi_1',
    status: 'succeeded',
    amount_received: 1500,
  })

  // 13. chargeOffSession card_error decline
  mockStripe('POST', /^\/v1\/payment_intents$/, 402, {
    error: {
      type: 'card_error',
      code: 'card_declined',
      decline_code: 'insufficient_funds',
      message: 'Your card has insufficient funds.',
      payment_intent: { id: 'pi_declined', status: 'requires_payment_method' },
    },
  })

  // 14. Stripe Connect: createConnectedAccount, createAccountLink, createTransfer, createPayout, getAccountStatus
  mockStripe('POST', /^\/v1\/accounts$/, 200, { id: 'acct_1' })
  mockStripe('POST', /^\/v1\/account_links$/, 200, {
    url: 'https://connect.stripe.com/setup/acct_1',
    expires_at: futureSec,
  })
  mockStripe('POST', /^\/v1\/transfers$/, 200, {
    id: 'tr_1',
    amount: 2000,
    currency: 'usd',
    destination: 'acct_1',
    transfer_group: 'order_99',
  })
  mockStripe('POST', /^\/v1\/payouts$/, 200, {
    id: 'po_1',
    amount: 1800,
    currency: 'usd',
    status: 'pending',
    arrival_date: futureSec,
  })
  mockStripe('GET', /^\/v1\/accounts\/acct_1$/, 200, {
    id: 'acct_1',
    type: 'express',
    charges_enabled: true,
    payouts_enabled: false,
    requirements: { currently_due: ['external_account'] },
  })

  const fixtures = queue.map((q) => ({ ...q }))
  const cases = {}
  delete process.env.STRIPE_SECRET_KEY
  delete process.env.STRIPE_WEBHOOK_SECRET
  delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET
  process.env.APP_ORIGIN = 'https://app.example'
  delete process.env.PAYMENTS_PLAN_UPDATED_PATH
  delete process.env.PAYMENTS_CHECKOUT_CANCEL_PATH

  cases.missingKey = await runCase(() => stripe.paymentProvider.verifySubscription('sub_1'))
  process.env.STRIPE_SECRET_KEY = secretKey
  stripe.getClient()._api.httpClient = Stripe.createFetchHttpClient(makeFakeFetch(queue, requests))

  cases.verifyCheckoutSession = await runCase(() =>
    stripe.paymentProvider.verifySubscription('cs_1'),
  )
  cases.verifyPastDue = await runCase(() =>
    stripe.paymentProvider.verifySubscription('sub_past_due'),
  )
  cases.verifyExpired = await runCase(() =>
    stripe.paymentProvider.verifySubscription('sub_expired'),
  )

  let storedRecord = null
  bond('paymentRecords', { findByUserId: async () => storedRecord })
  cases.updateNew = await runCase(() =>
    stripe.paymentProvider.updateSubscription({
      userId: 'u_s1',
      newProductId: 'price_pro',
      quantity: 3,
    }),
  )
  storedRecord = { data: { subscriptionId: 'sub_1', customerId: 'cus_1' } }
  cases.updateExisting = await runCase(() =>
    stripe.paymentProvider.updateSubscription({
      userId: 'u_s1',
      newProductId: 'price_team',
      quantity: 5,
    }),
  )
  storedRecord = { data: { subscriptionId: 'sub_pd', customerId: 'cus_1' } }
  cases.updatePastDueRefused = await runCase(() =>
    stripe.paymentProvider.updateSubscription({ userId: 'u_s1', newProductId: 'price_team' }),
  )
  storedRecord = { data: { subscriptionId: 'sub_1', customerId: 'cus_1' } }
  cases.cancelExisting = await runCase(() =>
    stripe.paymentProvider.cancelSubscription({ userId: 'u_s1' }),
  )
  cases.portalSession = await runCase(() =>
    stripe.paymentProvider.createPortalSession({
      userId: 'u_s1',
      returnUrl: 'https://app.example/billing',
    }),
  )
  unbond('paymentRecords')

  cases.setupIntent = await runCase(() =>
    stripe.paymentProvider.createSetupIntent({
      metadata: { userId: 'u_s1' },
      idempotencyKey: 'seti_idem_1',
    }),
  )
  cases.getPaymentMethod = await runCase(() => stripe.paymentProvider.getPaymentMethod('pm_1'))
  cases.detachPaymentMethod = await runCase(() =>
    stripe.paymentProvider.detachPaymentMethod('pm_1'),
  )
  cases.reportUsageOverage = await runCase(() =>
    stripe.reportUsageOverage({
      customerId: 'cus_1',
      amountCents: 450,
      priceId: 'price_overage',
      subscriptionId: 'sub_1',
      description: 'API overage',
      metadata: { period: '2026-01' },
      idempotencyKey: 'ov_1',
    }),
  )
  cases.chargeOffSessionOk = await runCase(() =>
    stripe.chargeOffSession({
      customerId: 'cus_1',
      amountCents: 1500,
      description: 'Top-up',
      idempotencyKey: 'chg_1',
    }),
  )
  cases.chargeOffSessionDeclined = await runCase(() =>
    stripe.chargeOffSession({
      customerId: 'cus_1',
      amountCents: 1500,
      paymentMethodId: 'pm_bad',
      idempotencyKey: 'chg_2',
    }),
  )
  cases.chargeOffSessionBadAmount = await runCase(() =>
    stripe.chargeOffSession({ customerId: 'cus_1', amountCents: 0, idempotencyKey: 'chg_3' }),
  )

  cases.connectCreateAccount = await runCase(() =>
    stripe.createConnectedAccount({
      type: 'express',
      country: 'US',
      email: 'seller@example.com',
      businessProfile: { name: 'Seller Shop', productDescription: 'Goods' },
      metadata: { sellerId: 's1' },
      idempotencyKey: 'acct_idem_1',
    }),
  )
  cases.connectAccountLink = await runCase(() =>
    stripe.createAccountLink({
      accountId: 'acct_1',
      returnUrl: 'https://app.example/connect/done',
      refreshUrl: 'https://app.example/connect/refresh',
      type: 'account_onboarding',
    }),
  )
  cases.connectTransfer = await runCase(() =>
    stripe.createTransfer({
      amount: 2000,
      currency: 'usd',
      destination: 'acct_1',
      transferGroup: 'order_99',
    }),
  )
  cases.connectPayout = await runCase(() =>
    stripe.createPayout({
      accountId: 'acct_1',
      amount: 1800,
      currency: 'usd',
      method: 'standard',
      idempotencyKey: 'po_idem_1',
    }),
  )
  cases.connectAccountStatus = await runCase(() => stripe.getAccountStatus('acct_1'))

  // Webhooks (standard + Connect)
  const nowSec = Math.floor(nowMs / 1000)
  const signStripe = (body, sec = webhookSecret, ts = nowSec) =>
    `t=${ts},v1=${createHmac('sha256', sec).update(`${ts}.${body}`).digest('hex')}`

  const whSubUpdated = JSON.stringify({
    id: 'evt_1',
    type: 'customer.subscription.updated',
    data: { object: activeSubObj },
  })
  const whSubDeleted = JSON.stringify({
    id: 'evt_2',
    type: 'customer.subscription.deleted',
    data: { object: { ...activeSubObj, status: 'canceled', canceled_at: nowSec } },
  })
  const whOther = JSON.stringify({
    id: 'evt_3',
    type: 'invoice.paid',
    data: { object: { id: 'in_1' } },
  })
  const whConnect = JSON.stringify({
    id: 'evt_4',
    type: 'account.updated',
    data: { object: { id: 'acct_1', charges_enabled: true } },
  })

  process.env.STRIPE_WEBHOOK_SECRET = webhookSecret
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = connectSecret

  const webhookCases = {
    subUpdated: await runCase(() =>
      stripe.paymentProvider.handleWebhookEvent({
        rawBody: whSubUpdated,
        headers: { 'Stripe-Signature': signStripe(whSubUpdated) },
      }),
    ),
    subDeleted: await runCase(() =>
      stripe.paymentProvider.handleWebhookEvent({
        rawBody: whSubDeleted,
        headers: { 'stripe-signature': signStripe(whSubDeleted) },
      }),
    ),
    nonSub: await runCase(() =>
      stripe.paymentProvider.handleWebhookEvent({
        rawBody: whOther,
        headers: { 'stripe-signature': signStripe(whOther) },
      }),
    ),
    badSig: await runCase(() =>
      stripe.paymentProvider.handleWebhookEvent({
        rawBody: whSubUpdated,
        headers: { 'stripe-signature': signStripe(whSubUpdated, 'whsec_wrong') },
      }),
    ),
    connectValid: await runCase(() =>
      stripe.processConnectWebhook(
        { 'stripe-signature': signStripe(whConnect, connectSecret), 'stripe-account': 'acct_1' },
        whConnect,
      ),
    ),
    connectMissingSig: await runCase(() => stripe.processConnectWebhook({}, whConnect)),
  }

  if (queue.length > 0) {
    throw new Error('Unconsumed Stripe fixtures: ' + queue.length)
  }

  delete process.env.STRIPE_SECRET_KEY
  delete process.env.STRIPE_WEBHOOK_SECRET
  delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET
  delete process.env.APP_ORIGIN

  return {
    nowMs,
    nowSec,
    env: {
      STRIPE_SECRET_KEY: secretKey,
      STRIPE_WEBHOOK_SECRET: webhookSecret,
      STRIPE_CONNECT_WEBHOOK_SECRET: connectSecret,
      APP_ORIGIN: 'https://app.example',
    },
    fixtures,
    requests,
    cases,
    webhookPayloads: {
      whSubUpdated,
      whSubDeleted,
      whOther,
      whConnect,
      sigSubUpdated: signStripe(whSubUpdated),
      sigSubDeleted: signStripe(whSubDeleted),
      sigOther: signStripe(whOther),
      sigBad: signStripe(whSubUpdated, 'whsec_wrong'),
      sigConnect: signStripe(whConnect, connectSecret),
    },
    webhookCases,
  }
}

const runners = {
  'kyc-stripe-identity': runKycStripeIdentity,
  'payments-revenuecat': runPaymentsRevenueCat,
  'payments-paypal': runPaymentsPayPal,
  'payments-google': runPaymentsGoogle,
  'payments-apple': runPaymentsApple,
  'payments-stripe': runPaymentsStripe,
}

if (target === 'all') {
  const out = {}
  for (const [name, fn] of Object.entries(runners)) {
    out[name] = await fn()
  }
  process.stdout.write(JSON.stringify(out))
} else if (runners[target]) {
  process.stdout.write(JSON.stringify(await runners[target]()))
} else {
  throw new Error(`Unknown target: ${target}`)
}
