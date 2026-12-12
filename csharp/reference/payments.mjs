import * as p from '@molecule/api-payments'
import {
  PaymentsCaptureLedger,
  createPaymentsCaptureProvider,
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
    portal,
  }),
)
