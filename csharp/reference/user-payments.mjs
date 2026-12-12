import { handlers, resource, authorizers } from '@molecule/api-resource-user'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import { createProvider as config } from '@molecule/api-config-env'
import {
  createPaymentsCaptureProvider,
  PaymentsCaptureLedger,
} from '@molecule/api-payments-capture'
const id = '11111111-1111-4111-8111-111111111111'
const user = { id }
setStore({
  findById: () => user,
  updateById: (_table, _id, props) => {
    Object.assign(user, props)
    return { affected: 1 }
  },
})
bond('config', config({ PAYMENT_NOTIFICATION_SECRET: 'temporary' }))
const provider = createPaymentsCaptureProvider({ ledger: new PaymentsCaptureLedger() })
bond('payments', 'stripe', provider)
const cases = []
let catalog = false,
  ledger = false
async function run(op, body = {}, provider = 'stripe', query = {}) {
  const req = { params: { id, provider }, body, query, headers: {} }
  const { statusCode, body: result } = await handlers[op](resource)(req)
  cases.push({ catalog, ledger, op, provider, body, query, statusCode, result })
}
await run('updatePlan')
await run('updatePlan', { planKey: 'pro' })
await run('updatePlan', { planKey: '' })
await run('verifyPayment')
await run('verifyPayment', {}, 'missing')
catalog = true
const plans = [
  { planKey: '' },
  { planKey: 'pro', platformKey: 'stripe', platformProductId: 'pro' },
  { planKey: 'manual' },
  { planKey: 'mobile', platformKey: 'apple', platformProductId: 'app' },
]
bond('plans', {
  findPlan: (key) => plans.find((p) => p.planKey === key),
  findPlanByProductId: (id) => plans.find((p) => p.platformProductId === id),
})
bond('payments', 'apple', { verifyFlow: 'receipt' })
for (const value of [null, false, 0, 'unknown', 'manual', 'mobile', ''])
  await run('updatePlan', { planKey: value })
for (const body of [
  {},
  { receipt: 'abc' },
  { planKey: 'pro', receipt: 'abc' },
  { planKey: 'mobile', receipt: 'abc' },
])
  await run('verifyPayment', body, 'apple')
await run('verifyPayment')
await run('verifyPayment', { subscriptionId: 'invalid' })
for (const name of ['subscription_id', 'subscriptionId', 'token'])
  await run('verifyPayment', {}, 'stripe', { [name]: 'invalid' })
await run('handlePaymentNotification')
await run('updatePlan', { planKey: 'pro', quantity: 1234 })
await run('verifyPayment', { subscriptionId: 'cs_capture_000001' })
ledger = true
const records = []
bond('paymentRecords', {
  findByUserId: () => records[0],
  findByTransaction: (_, id) => records.find((r) => r.transactionId === id),
  store: (r) => records.push(r),
})
await run('verifyPayment', { subscriptionId: 'sub_capture_000001' })
await run('verifyPayment', { subscriptionId: 'cs_capture_000001' })
await run('verifyPayment', { subscriptionId: 'sub_capture_000001' })
await run('updatePlan', { planKey: 'pro', quantity: 1.75 })
await run('updatePlan', { planKey: '' })
const auth = []
for (const name of ['stripe', 'apple', 'missing'])
  for (const supplied of ['', 'temporary', 'incorrect'])
    for (const header of [false, true]) {
      let reason
      authorizers.requireWebhookAuthenticity()(
        {
          params: { provider: name },
          headers: header ? { 'x-payment-notification-secret': supplied } : {},
          query: header ? {} : { secret: supplied },
        },
        {},
        (e) => {
          reason = e
        },
      )
      auth.push({ name, supplied, header, reason })
    }
console.log(JSON.stringify({ cases, auth }))
