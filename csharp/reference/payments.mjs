import * as p from '@molecule/api-payments'
import {
  DEFAULT_CAPTURE_WEBHOOK_SECRET,
  PaymentsCaptureLedger,
  createPaymentsCaptureProvider,
  isPaymentsCaptureError,
  signCaptureWebhookPayload,
} from '@molecule/api-payments-capture'
import { handlers } from '@molecule/api-resource-user'
import { bond } from '@molecule/api-bond'
import { addTranslations } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
addTranslations('en', en)
const cases = []
const keys = [
  'PORT',
  'APP_ORIGIN',
  'ORIGIN',
  'PAYMENTS_PLAN_UPDATED_PATH',
  'PAYMENTS_CHECKOUT_CANCEL_PATH',
  'PAYMENTS_BILLING_RETURN_PATH',
]
for (const config of [
  {},
  { PORT: '0' },
  { PORT: 'foobar' },
  { PORT: '5010' },
  { ORIGIN: 'https://test.example////' },
  {
    APP_ORIGIN: 'https://app.example/',
    ORIGIN: 'https://ignore.example',
    PAYMENTS_PLAN_UPDATED_PATH: 'paid',
    PAYMENTS_CHECKOUT_CANCEL_PATH: '/stop',
    PAYMENTS_BILLING_RETURN_PATH: 'home',
  },
]) {
  for (const key of keys) delete process.env[key]
  Object.assign(process.env, config)
  for (const provider of ['stripe', 'P & P/é', "a!'()*"]) {
    for (const sessionIdToken of ['', '{SESSION}']) {
      const paths = [
        '',
        'account',
        '/account',
        '//external.example',
        '/a\\b',
        'https://outside.example',
        '/ok?foo=1#test',
      ]
      cases.push({
        config,
        provider,
        sessionIdToken,
        paths,
        redirect: p.resolveCheckoutRedirectUrls({ provider, sessionIdToken }),
        urls: paths.map(p.resolveBillingPortalReturnUrl),
      })
    }
  }
}
const status = [
  'active',
  'trialing',
  'expired',
  'pending',
  'unknown',
  'past_due',
  'canceled',
  'paused',
]
const errors = [
  null,
  {},
  'bad',
  { errorKey: 'config.notConfigured', statusCode: '403' },
  { errorKey: 'other', statusCode: 500 },
  { errorKey: 'config.notConfigured', statusCode: 503 },
]
const results = []
for (const autoCompleteCheckout of [true, false]) {
  const ledger = new PaymentsCaptureLedger()
  let now = Date.parse('2024-01-31T12:15:00Z')
  const store = createPaymentsCaptureProvider({
    now: () => now,
    autoCompleteCheckout,
    strictCatalog: true,
    ledger,
    catalog: {
      basic: { productId: 'X', unitAmount: 1200 },
      pro: { productId: 'Y', unitAmount: 2400, interval: 'year' },
    },
  })
  const events = []
  const userId = 'one'
  const update = (newProductId, quantity = 2) =>
    store.updateSubscription({ userId, newProductId, quantity })
  events.push(
    await store.createPortalSession({ userId }),
    await update('missing'),
    await update('basic'),
    await update('basic'),
  )
  const first = ledger.records.checkoutSessions[0].id
  if (!autoCompleteCheckout) {
    events.push(
      await store.verifySubscription(first),
      store.completeCheckout(first, { outcome: 'declined' }),
      await update('basic'),
    )
    store.completeCheckout(ledger.records.checkoutSessions.at(-1).id)
  }
  const session = ledger.records.checkoutSessions.at(-1)
  const id = session.subscriptionId
  events.push(
    await store.verifySubscription(session.id),
    await store.verifySubscription(id),
    await store.createPortalSession({ userId }),
    await update('pro', 3),
    store.failRenewal(id),
    await store.verifySubscription(id),
    await update('basic'),
    store.renewSubscription(id),
    await store.cancelSubscription({ userId }),
    await store.verifySubscription(id),
    store.refund({ subscriptionId: id, reason: 'other' }),
    await store.verifySubscription(id),
  )
  const setup = await store.createSetupIntent({ customerId: session.customerId })
  events.push(setup)
  const method = store.confirmSetupIntent(setup.id)
  events.push(
    await store.getPaymentMethod(method.id),
    await store.detachPaymentMethod(method.id),
    await store.detachPaymentMethod(method.id),
    await store.getPaymentMethod(method.id),
  )
  results.push({
    autoCompleteCheckout,
    events,
    sessions: ledger.records.checkoutSessions,
    subscriptions: ledger.records.subscriptions,
  })
}

// Extended capture contracts: intervals, settle, 404/409/501 errors, setupIntent w/o customerId,
// custom card, refund cancel:false & explicit amount, full ledger snapshot & clear,
// buildWebhookRequest / handleWebhookEvent, and production dev-secret refusal.
async function captureErr(fn) {
  try {
    await fn()
    return null
  } catch (e) {
    return {
      isCaptureError: isPaymentsCaptureError(e),
      errorKey: e.errorKey ?? null,
      statusCode: e.statusCode ?? null,
      message: e.message,
    }
  }
}

const extended = {}
{
  let now = Date.parse('2024-06-01T00:00:00Z')
  const ledger = new PaymentsCaptureLedger()
  const store = createPaymentsCaptureProvider({
    now: () => now,
    ledger,
    catalog: {
      daily: { productId: 'P_DAY', interval: 'day', unitAmount: 500, currency: 'eur' },
      weekly: { productId: 'P_WEEK', interval: 'week', unitAmount: 2000, currency: 'usd' },
    },
  })

  extended.meta = { isCapture: store.isCapture, webhookSecret: store.webhookSecret }

  // Day & week intervals + renew
  await store.updateSubscription({ userId: 'u_day', newProductId: 'daily', quantity: 1 })
  const daySub = structuredClone(ledger.records.subscriptions[0])
  const dayRenewed = store.renewSubscription(daySub.id)

  await store.updateSubscription({ userId: 'u_week', newProductId: 'weekly', quantity: 2 })
  const weekSub = structuredClone(ledger.records.subscriptions[1])
  const weekRenewed = store.renewSubscription(weekSub.id)

  // Refund with cancelSubscription: false & explicit amount, plus unlisted price refund (amount: null)
  const partialRefund = store.refund({
    subscriptionId: weekSub.id,
    amount: 750,
    reason: 'partial',
    cancelSubscription: false,
  })
  const weekAfterPartial = await store.verifySubscription(weekSub.id)

  await store.updateSubscription({
    userId: 'u_unlisted',
    newProductId: 'unlisted_plan',
    quantity: 1,
  })
  const unlistedSub = ledger.records.subscriptions[2]
  const unlistedRefund = store.refund({ subscriptionId: unlistedSub.id, cancelSubscription: false })

  // Settle: cancel at period end, advance clock past period end -> transitions to canceled
  await store.cancelSubscription({ userId: 'u_day' })
  const dayBeforeExpiry = await store.verifySubscription(daySub.id)
  now = dayRenewed.currentPeriodEnd * 1000
  const dayAtExpiry = await store.verifySubscription(daySub.id)
  const dayAfterSettle = store.getCaptured().subscriptions.find((s) => s.id === daySub.id)
  // New checkout opens after settled cancellation
  const newCheckoutAfterSettle = await store.updateSubscription({
    userId: 'u_day',
    newProductId: 'daily',
    quantity: 1,
  })

  // CreateSetupIntent without customerId (with metadata.userId & without) + custom card fields
  const autoSetup = await store.createSetupIntent({ metadata: { userId: 'u_card', tier: 'gold' } })
  const customCard = store.confirmSetupIntent(autoSetup.id, {
    brand: 'mastercard',
    last4: '1111',
    expMonth: 6,
    expYear: 2030,
  })
  const anonSetup = await store.createSetupIntent({})

  // Portal session with explicit returnUrl
  const portalCustom = await store.createPortalSession({
    userId: 'u_week',
    returnUrl: 'https://app.example/billing',
  })

  // BuildWebhookRequest (subscriptionId, checkoutSessionId, explicit object, custom signedAt/secret)
  const subWebhookReq = store.buildWebhookRequest({
    type: 'customer.subscription.updated',
    subscriptionId: weekSub.id,
  })
  const sessionWebhookReq = store.buildWebhookRequest({
    type: 'checkout.session.completed',
    checkoutSessionId: ledger.records.checkoutSessions[0].id,
  })
  const objWebhookReq = store.buildWebhookRequest({
    type: 'invoice.paid',
    object: { id: 'in_1', paid: true },
  })
  const forgedWebhookReq = store.buildWebhookRequest({
    type: 'customer.subscription.updated',
    subscriptionId: weekSub.id,
    secret: 'whsec_wrong',
  })
  const staleWebhookReq = store.buildWebhookRequest({
    type: 'customer.subscription.updated',
    subscriptionId: weekSub.id,
    signedAt: now - 400_000,
  })

  // HandleWebhookEvent: valid, case-insensitive header, forged, stale, missing sig, invalid JSON, missing type
  const handledSub = await store.handleWebhookEvent(subWebhookReq)
  const handledUpperHeader = await store.handleWebhookEvent({
    rawBody: sessionWebhookReq.rawBody,
    headers: { 'Stripe-Signature': sessionWebhookReq.headers['stripe-signature'] },
  })
  const handledForged = await store.handleWebhookEvent(forgedWebhookReq)
  const handledStale = await store.handleWebhookEvent(staleWebhookReq)
  const handledMissingSig = await store.handleWebhookEvent({
    rawBody: subWebhookReq.rawBody,
    headers: {},
  })
  const badJsonBody = '{not-json'
  const handledBadJson = await store.handleWebhookEvent({
    rawBody: badJsonBody,
    headers: {
      'stripe-signature': signCaptureWebhookPayload(
        badJsonBody,
        store.webhookSecret,
        Math.floor(now / 1000),
      ),
    },
  })
  const noTypeBody = JSON.stringify({ id: 'evt_notype', data: {} })
  const handledNoType = await store.handleWebhookEvent({
    rawBody: noTypeBody,
    headers: {
      'stripe-signature': signCaptureWebhookPayload(
        noTypeBody,
        store.webhookSecret,
        Math.floor(now / 1000),
      ),
    },
  })

  // 404 / 409 / 501 errors
  const errorCases = {
    completeMissing: await captureErr(() => store.completeCheckout('cs_missing')),
    completeAlready: await captureErr(() =>
      store.completeCheckout(ledger.records.checkoutSessions[0].id),
    ),
    renewMissing: await captureErr(() => store.renewSubscription('sub_missing')),
    renewCanceled: await captureErr(() => store.renewSubscription(daySub.id)),
    failMissing: await captureErr(() => store.failRenewal('sub_missing')),
    failCanceled: await captureErr(() => store.failRenewal(daySub.id)),
    refundMissing: await captureErr(() => store.refund({ subscriptionId: 'sub_missing' })),
    setupCustomerMissing: await captureErr(() =>
      store.createSetupIntent({ customerId: 'cus_missing' }),
    ),
    confirmMissing: await captureErr(() => store.confirmSetupIntent('seti_missing')),
    confirmAlready: await captureErr(() => store.confirmSetupIntent(autoSetup.id)),
    webhookSubMissing: await captureErr(() =>
      store.buildWebhookRequest({
        type: 'customer.subscription.updated',
        subscriptionId: 'sub_missing',
      }),
    ),
    webhookSessionMissing: await captureErr(() =>
      store.buildWebhookRequest({
        type: 'checkout.session.completed',
        checkoutSessionId: 'cs_missing',
      }),
    ),
    webhookEmpty: await captureErr(() => store.buildWebhookRequest({ type: 'x' })),
    verifyReceipt: await captureErr(() => store.verifyReceipt('rcpt', 'prod_1')),
    verifyPurchase: await captureErr(() => store.verifyPurchase('tok', 'prod_2')),
    parseNotification: await captureErr(() => store.parseNotification({ kind: 'apple' })),
  }

  // Full snapshot BEFORE clear() and verify clear() resets counters & empties ledger without mutating snapshot
  const fullSnapshot = store.getCaptured()
  store.clear()
  const emptyAfterClear = store.getCaptured()
  await store.updateSubscription({ userId: 'u_fresh', newProductId: 'daily', quantity: 1 })
  const firstIdAfterClear = store.getCaptured().checkoutSessions[0].id

  extended.intervalsAndSettle = {
    daySub,
    dayRenewed,
    weekSub,
    weekRenewed,
    partialRefund,
    weekAfterPartial,
    unlistedRefund,
    dayBeforeExpiry,
    dayAtExpiry,
    dayAfterSettle,
    newCheckoutAfterSettle,
  }
  extended.setupAndPortal = { autoSetup, customCard, anonSetup, portalCustom }
  extended.webhooks = {
    subWebhookReq,
    sessionWebhookReq,
    objWebhookReq,
    handledSub,
    handledUpperHeader,
    handledForged,
    handledStale,
    handledMissingSig,
    handledBadJson,
    handledNoType,
  }
  extended.errorCases = errorCases
  extended.fullSnapshot = fullSnapshot
  extended.emptyAfterClear = emptyAfterClear
  extended.firstIdAfterClear = firstIdAfterClear
}

// Production guard: NODE_ENV === 'production' refuses default dev secret, accepts custom secret
const productionGuard = {}
{
  const prevNodeEnv = process.env.NODE_ENV
  const prevSecret = process.env.PAYMENTS_CAPTURE_WEBHOOK_SECRET
  try {
    process.env.NODE_ENV = 'production'
    delete process.env.PAYMENTS_CAPTURE_WEBHOOK_SECRET
    const now = Date.parse('2024-06-01T00:00:00Z')
    const defaultProd = createPaymentsCaptureProvider({
      now: () => now,
      ledger: new PaymentsCaptureLedger(),
    })
    const req = defaultProd.buildWebhookRequest({ type: 'invoice.paid', object: { id: 'in_prod' } })
    productionGuard.defaultSecretRefused = await captureErr(() =>
      defaultProd.handleWebhookEvent(req),
    )

    const customSecretProd = createPaymentsCaptureProvider({
      now: () => now,
      webhookSecret: 'whsec_real_prod_override',
      ledger: new PaymentsCaptureLedger(),
    })
    const reqCustom = customSecretProd.buildWebhookRequest({
      type: 'invoice.paid',
      object: { id: 'in_prod_ok' },
    })
    productionGuard.customSecretAccepted = await customSecretProd.handleWebhookEvent(reqCustom)

    process.env.PAYMENTS_CAPTURE_WEBHOOK_SECRET = 'whsec_env_prod_override'
    const envSecretProd = createPaymentsCaptureProvider({
      now: () => now,
      ledger: new PaymentsCaptureLedger(),
    })
    const reqEnv = envSecretProd.buildWebhookRequest({
      type: 'invoice.paid',
      object: { id: 'in_prod_env' },
    })
    productionGuard.envSecretAccepted = await envSecretProd.handleWebhookEvent(reqEnv)
    productionGuard.defaultSecretConstant = DEFAULT_CAPTURE_WEBHOOK_SECRET
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
    if (prevSecret === undefined) delete process.env.PAYMENTS_CAPTURE_WEBHOOK_SECRET
    else process.env.PAYMENTS_CAPTURE_WEBHOOK_SECRET = prevSecret
  }
}

const portal = []
const store = createPaymentsCaptureProvider({ ledger: new PaymentsCaptureLedger() })
bond('payments', 'stripe', store)
bond('payments', 'other', {})
for (const [provider, returnPath] of [
  ['other', '/'],
  ['stripe', '/'],
  ['stripe', '/account'],
  ['stripe', '//outside.example'],
  ['stripe', '/back\\slash'],
]) {
  if (portal.length === 2) await store.updateSubscription({ userId: 'one', newProductId: 'plan' })
  const { statusCode, body } = await handlers.billingPortal()({
    params: { provider, id: 'one' },
    body: { returnPath },
  })
  portal.push({ provider, returnPath, statusCode, body })
}
process.stdout.write(
  JSON.stringify({
    cases,
    status,
    active: status.map(p.isActiveStatus),
    errors,
    configErrors: errors.map(p.isConfigNotConfiguredError),
    results,
    extended,
    productionGuard,
    portal,
  }),
)
