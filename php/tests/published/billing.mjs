import { text as readStdin } from 'node:stream/consumers'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import { handlers, resource } from '@molecule/api-resource-user'
import { simpleProvider } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import { en as billing } from '@molecule/api-locales-user-payments'
simpleProvider.addTranslations('en', { ...en, ...billing })
const { id } = JSON.parse(await readStdin(process.stdin))
const user = { id, planKey: '' }
const plans = [
  { planKey: '' },
  { planKey: 'pro', platformKey: 'pay', platformProductId: 'p1' },
  { planKey: 'app', platformKey: 'store', platformProductId: 'm1' },
  { planKey: 'paid' },
]
setStore({
  findById: async () => user,
  updateById: async (t, id, props) => {
    Object.assign(user, props)
    return { affected: 1 }
  },
})
bond('plans', {
  findPlan: (k) => plans.find((p) => p.planKey === k),
  findPlanByProductId: (k) => plans.find((p) => p.platformProductId === k),
})
const calls = []
const verified = {
  transactionId: 'tx',
  productId: 'p1',
  autoRenews: true,
  expiresAt: '2030-10-23T00:00:00.000Z',
  data: { viaCheckoutSession: true, customerId: 'owner' },
}
bond('payments', 'pay', {
  updateSubscription: async (args) => {
    calls.push(args)
    return { checkoutUrl: 'https://pay.invalid/session' }
  },
  createPortalSession: async (args) => ({ id: 'example', url: 'https://pay.invalid/portal' }),
  verifySubscription: async (ref) =>
    ref === 'valid'
      ? verified
      : ref === 'foreign'
        ? { ...verified, data: { customerId: 'other' } }
        : null,
})
bond('payments', 'store', {
  verifyReceipt: async (r) =>
    r === 'valid' ? { ...verified, productId: 'm1', transactionId: 'storeTx' } : null,
})
const stored = new Map()
bond('paymentRecords', {
  findByTransaction: async (k, id) => stored.get(k + id),
  findByUserId: async () => undefined,
  store: async (record) => stored.set(record.platformKey + record.transactionId, record),
})
const rows = []
for (const [name, provider, body, query = {}] of [
  ['updatePlan', '', {}],
  ['updatePlan', '', { planKey: 'invalid' }],
  ['updatePlan', '', { planKey: 'paid' }],
  ['updatePlan', '', { planKey: 'app' }],
  ['updatePlan', '', { planKey: 'pro', quantity: 2000 }],
  ['updatePlan', '', { planKey: 'pro', quantity: 0 }],
  ['updatePlan', '', { planKey: '' }],
  ['billingPortal', 'store', {}],
  ['billingPortal', 'pay', {}],
  ['verifyPayment', 'store', {}],
  ['verifyPayment', 'store', { receipt: 'invalid', planKey: 'pro' }],
  ['verifyPayment', 'store', { receipt: 'invalid', planKey: 'app' }],
  ['verifyPayment', 'pay', {}],
  ['verifyPayment', 'pay', { subscriptionId: 'foreign' }],
  ['verifyPayment', 'pay', { subscriptionId: 'invalid' }],
  ['verifyPayment', 'store', { receipt: 'valid', planKey: 'app' }],
  ['verifyPayment', 'pay', {}, { subscription_id: 'valid' }],
  ['verifyPayment', 'pay', { subscriptionId: 'valid' }],
]) {
  const response = await handlers[name](resource)({ params: { id, provider }, body, query })
  rows.push({ name, provider, body, query, response })
}
process.stdout.write(JSON.stringify({ plans, rows, calls, verified }))
