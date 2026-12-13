process.env.APP_ORIGIN = 'https://app.example.test'
for (const k of [
  'PAYMENTS_PLAN_UPDATED_PATH',
  'PAYMENTS_CHECKOUT_CANCEL_PATH',
  'PAYMENTS_BILLING_RETURN_PATH',
])
  delete process.env[k]
const { createPaymentsCaptureProvider, PaymentsCaptureLedger } =
  await import('@molecule/api-payments-capture')
const catalog = {
  small: { productId: 'pro', unitAmount: 200, interval: 'month' },
  team: { productId: 'team', unitAmount: 450, currency: 'eur', interval: 'year' },
  day: { productId: 'day', unitAmount: 25, interval: 'day' },
  week: { productId: 'week', unitAmount: 30, interval: 'week' },
}
const runs = []
for (const auto of [true, false])
  for (const price of Object.keys(catalog)) {
    let now = Date.parse(price === 'team' ? '2024-02-29T12:00:00Z' : '2024-01-31T12:00:00Z')
    const provider = createPaymentsCaptureProvider({
      catalog,
      autoCompleteCheckout: auto,
      strictCatalog: true,
      ledger: new PaymentsCaptureLedger(),
      now: () => now,
    })
    const rows = []
    async function run(method, ...args) {
      const row = { method, args, now }
      try {
        row.value = await provider[method](...args)
      } catch (e) {
        row.error = e.message
        row.key = e.errorKey
        row.status = e.statusCode
      }
      const {
        customers,
        checkoutSessions,
        subscriptions,
        portalSessions,
        refunds,
        setupIntents,
        paymentMethods,
      } = provider.getCaptured()
      row.snapshot = {
        customers,
        checkoutSessions,
        subscriptions,
        portalSessions,
        refunds,
        setupIntents,
        paymentMethods,
      }
      rows.push(row)
    }
    const userId = 'u1'
    const update = (newProductId, quantity = 2.5) =>
      run('updateSubscription', { userId, newProductId, quantity })
    const sid = 'cs_capture_000001',
      sub = 'sub_capture_000001'
    await run('cancelSubscription', { userId })
    await run('createPortalSession', { userId })
    await update('invalid')
    await update(price)
    await run('verifySubscription', sid)
    if (!auto) {
      now += 299999
      await update(price)
      await run('completeCheckout', sid, {})
    }
    await run('completeCheckout', sid, {})
    await run('completeCheckout', 'missing', {})
    await run('createPortalSession', { userId, returnUrl: 'https://app.example.test/return' })
    await run('createPortalSession', { userId })
    await run('verifySubscription', sid)
    await run('verifySubscription', sub)
    await run('failRenewal', sub)
    await run('failRenewal', sub)
    await run('verifySubscription', sid)
    await update('team')
    await run('renewSubscription', sub)
    await update('team', 0)
    await run('refund', {
      subscriptionId: sub,
      reason: 'duplicate',
      cancelSubscription: false,
      amount: 10,
    })
    await run('cancelSubscription', { userId })
    await run('verifySubscription', sub)
    now = provider.getCaptured().subscriptions[0].currentPeriodEnd * 1000
    await run('verifySubscription', sub)
    await run('renewSubscription', sub)
    await run('cancelSubscription', { userId })
    await update('small')
    if (!auto) {
      await run('completeCheckout', 'cs_capture_000002', { outcome: 'declined' })
      await update('small')
      await run('completeCheckout', 'cs_capture_000003', {})
    }
    await run('refund', {
      subscriptionId: 'sub_capture_000002',
      reason: 'duplicate',
      cancelSubscription: true,
    })
    await run('verifySubscription', 'sub_capture_000002')
    await run('renewSubscription', 'invalid')
    await run('createSetupIntent', { customerId: 'missing' })
    await run('createSetupIntent', { customerId: 'cus_capture_000001' })
    await run('createSetupIntent', { metadata: { userId: 'u2' } })
    await run('createSetupIntent', {})
    await run('confirmSetupIntent', 'missing', {})
    await run('confirmSetupIntent', 'seti_capture_000001', {})
    await run('confirmSetupIntent', 'seti_capture_000001', {})
    await run('confirmSetupIntent', 'seti_capture_000002', {
      brand: 'mastercard',
      last4: '1234',
      expYear: 2034,
      expMonth: 4,
    })
    for (const id of ['missing', 'pm_capture_000001', 'pm_capture_000002']) {
      await run('getPaymentMethod', id)
      await run('detachPaymentMethod', id)
      await run('detachPaymentMethod', id)
      await run('getPaymentMethod', id)
    }
    await run('clear')
    runs.push({ auto, rows })
  }
console.log(JSON.stringify({ catalog, runs }))
