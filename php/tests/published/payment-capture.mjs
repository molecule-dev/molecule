import {
  createPaymentsCaptureProvider,
  PaymentsCaptureLedger,
} from '@molecule/api-payments-capture'
process.env.APP_ORIGIN = 'https://local.example'
delete process.env.PAYMENTS_BILLING_RETURN_PATH
delete process.env.PAYMENTS_PLAN_UPDATED_PATH
delete process.env.PAYMENTS_CHECKOUT_CANCEL_PATH
const options = {
  strictCatalog: true,
  autoCompleteCheckout: false,
  webhookSecret: 'fixture',
  catalog: {
    monthly: { productId: 'pro', unitAmount: 800 },
    annual: { productId: 'premium', currency: 'eur', unitAmount: 8500, interval: 'year' },
  },
}
let time = Date.UTC(2024, 0, 31, 12)
const p = createPaymentsCaptureProvider({
  ...options,
  ledger: new PaymentsCaptureLedger(),
  now: () => time,
})
const userId = 'u1',
  input = { userId, newProductId: 'monthly', quantity: 2.8 },
  annual = { userId, newProductId: 'annual', quantity: 3 },
  subscriptionId = 'sub_capture_000001',
  checkoutSessionId = 'cs_capture_000001',
  intent = 'seti_capture_000001',
  pm = 'pm_capture_000001'
const cases = []
async function run(method, ...args) {
  const item = { time, method, args }
  try {
    item.result = (await p[method](...args)) ?? null
  } catch (e) {
    item.error = e.message
    item.key = e.errorKey
    item.status = e.statusCode
  }
  cases.push(item)
  return item.result
}
await run('createPortalSession', { userId })
await run('cancelSubscription', { userId })
await run('updateSubscription', { userId, newProductId: 'invalid' })
await run('updateSubscription', input)
await run('updateSubscription', input)
await run('verifySubscription', checkoutSessionId)
await run('completeCheckout', checkoutSessionId)
await run('completeCheckout', checkoutSessionId)
await run('verifySubscription', checkoutSessionId)
await run('verifySubscription', subscriptionId)
await run('updateSubscription', annual)
await run('createPortalSession', { userId })
await run('createSetupIntent', { customerId: 'missing' })
await run('createSetupIntent', { customerId: 'cus_capture_000001', metadata: { userId } })
await run('confirmSetupIntent', intent, { brand: 'mastercard' })
await run('confirmSetupIntent', intent)
await run('getPaymentMethod', pm)
await run('detachPaymentMethod', pm)
await run('getPaymentMethod', pm)
await run('detachPaymentMethod', pm)
const type = 'customer.subscription.updated'
for (const data of [
  { type, subscriptionId },
  { type: 'checkout.session.completed', checkoutSessionId },
  { type, object: { customer: 'example', status: 'unpaid' } },
  { type, subscriptionId, signedAt: time - 301000 },
  { type, subscriptionId, secret: 'wrong' },
]) {
  const request = await run('buildWebhookRequest', data)
  await run('handleWebhookEvent', request)
  await run('handleWebhookEvent', { ...request, rawBody: request.rawBody + ' ' })
}
await run('failRenewal', subscriptionId)
await run('failRenewal', subscriptionId)
await run('verifySubscription', subscriptionId)
await run('updateSubscription', input)
await run('renewSubscription', subscriptionId)
await run('refund', { subscriptionId, cancelSubscription: false, reason: 'review' })
await run('cancelSubscription', { userId })
await run('verifySubscription', subscriptionId)
time += 4 * 365 * 86400000
await run('verifySubscription', subscriptionId)
await run('renewSubscription', subscriptionId)
await run('updateSubscription', input)
await run('completeCheckout', 'cs_capture_000002', { outcome: 'declined' })
await run('updateSubscription', input)
await run('completeCheckout', 'cs_capture_000003')
await run('refund', { subscriptionId: 'sub_capture_000002' })
await run('verifyReceipt', 'dummy', 'app')
await run('verifyPurchase', 'dummy', 'app')
await run('parseNotification', { field: 'value' })
await run('getCaptured')
await run('clear')
await run('getCaptured')
console.log(JSON.stringify({ cases, options }))
