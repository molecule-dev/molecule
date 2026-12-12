import { createPaymentsCaptureProvider } from '@molecule/api-payments-capture'
import { randomBytes } from 'node:crypto'
const webhookSecret = randomBytes(32).toString('hex')
const catalog = {
  basic: { productId: 'base', unitAmount: 700, interval: 'month' },
  team: { productId: 'pro', unitAmount: 3200, currency: 'eur', interval: 'week' },
}
const start = Date.UTC(2024, 0, 31, 17, 5, 21, 897)
let time = start
const p = createPaymentsCaptureProvider({
  catalog,
  webhookSecret,
  strictCatalog: true,
  autoCompleteCheckout: false,
  now: () => time,
})
const trace = []
async function run(method, ...args) {
  let result
  try {
    result = await p[method](...args)
  } catch (error) {
    if (!error.errorKey) throw error
    result = [error.errorKey, error.statusCode, error.message]
  }
  trace.push({ method, args, result, time })
  return result
}
const user = { userId: 'alice' }
const basic = { ...user, newProductId: 'basic', quantity: 1.75 }
const team = { ...user, newProductId: 'team', quantity: 3 }
const sub = 'sub_capture_000001'
const id = 'cs_capture_000002'
await run('createPortalSession', user)
await run('cancelSubscription', user)
await run('updateSubscription', { ...user, newProductId: 'missing' })
await run('updateSubscription', basic)
await run('updateSubscription', basic)
await run('completeCheckout', 'cs_capture_000001', { outcome: 'declined' })
await run('updateSubscription', basic)
await run('verifySubscription', id)
await run('completeCheckout', id)
await run('completeCheckout', id)
await run('verifySubscription', id)
await run('verifySubscription', sub)
await run('createPortalSession', user)
await run('updateSubscription', team)
for (const input of [
  { subscriptionId: sub, type: 'customer.subscription.updated' },
  { checkoutSessionId: id, type: 'checkout.session.completed' },
  { subscriptionId: sub, type: 'customer.subscription.deleted', signedAt: start - 301000 },
  { object: { status: 'unpaid' }, type: 'customer.subscription.paused' },
]) {
  const request = await run('buildWebhookRequest', input)
  await run('handleWebhookEvent', request)
  await run('handleWebhookEvent', { ...request, rawBody: request.rawBody + ' ' })
}
await run('handleWebhookEvent', {})
await run('failRenewal', sub)
await run('failRenewal', sub)
await run('updateSubscription', basic)
await run('verifySubscription', sub)
await run('renewSubscription', sub)
await run('refund', {
  subscriptionId: sub,
  cancelSubscription: false,
  reason: 'requested_by_customer',
})
await run('cancelSubscription', user)
await run('verifySubscription', sub)
time += 365 * 86400000
await run('verifySubscription', sub)
await run('renewSubscription', sub)
await run('updateSubscription', team)
await run('completeCheckout', 'cs_capture_000003')
await run('refund', { subscriptionId: 'sub_capture_000002', amount: 100 })
await run('createSetupIntent', { customerId: 'missing' })
const intent = await run('createSetupIntent', { metadata: user })
const pm = await run('confirmSetupIntent', intent.id, { last4: '1234' })
await run('confirmSetupIntent', intent.id)
await run('getPaymentMethod', pm.id)
await run('detachPaymentMethod', pm.id)
await run('detachPaymentMethod', pm.id)
await run('getPaymentMethod', pm.id)
await run('verifyReceipt', 'discard', 'basic')
await run('verifyPurchase', 'discard', 'team')
await run('parseNotification', {})
console.log(JSON.stringify({ catalog, webhookSecret, trace, ledger: p.getCaptured() }))
