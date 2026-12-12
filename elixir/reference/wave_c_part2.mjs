import * as payApple from '@molecule/api-payments-apple'
import * as payCapture from '@molecule/api-payments-capture'
import * as payGoogle from '@molecule/api-payments-google'
import * as payPaypal from '@molecule/api-payments-paypal'
import * as payRc from '@molecule/api-payments-revenuecat'
import * as payStripe from '@molecule/api-payments-stripe'
import * as billing from '@molecule/api-billing-routes'
import crypto from 'node:crypto'

async function withFetch(handler, fn) {
  const orig = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const req = {
      url: typeof url === 'string' ? url : url.url,
      method: (init.method || 'GET').toUpperCase(),
      headers: Object.fromEntries(new Headers(init.headers || {}).entries()),
      body:
        init.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : (init.body ?? null),
    }
    calls.push(req)
    return handler(req, calls.length - 1)
  }
  try {
    const result = await fn(calls)
    return { result, calls }
  } finally {
    globalThis.fetch = orig
  }
}

function jsonResp(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const futureMs = Date.now() + 86400 * 1000 * 30
const pastMs = Date.now() - 86400 * 1000

// 1. Apple Payments
const appleResp = {
  status: 0,
  environment: 'Production',
  receipt: { bundle_id: 'com.example.app' },
  latest_receipt_info: [
    {
      original_transaction_id: 'orig-1',
      product_id: 'pro_monthly',
      purchase_date_ms: String(pastMs),
      expires_date_ms: String(futureMs),
      is_trial_period: 'false',
    },
  ],
  pending_renewal_info: [{ original_transaction_id: 'orig-1', auto_renew_status: '1' }],
}
const appleLatest = payApple.getLatestSubscription(appleResp)
const appleNorm = payApple.normalizeSubscription(appleLatest, appleResp)
const appleStatuses = [0, 21004, 21007].map((c) => payApple.describeAppleStatus(c))

// 2. Payments Capture
const cap = payCapture.createPaymentsCaptureProvider({ autoCompleteCheckout: true })
const capUp = await cap.updateSubscription({
  userId: 'u-1',
  newProductId: 'price_pro',
  quantity: 2,
})
const capSnap1 = cap.getCaptured()
const capSubId = capSnap1.subscriptions[0].id
const capVer = await cap.verifySubscription(capSubId)
const capWhReq = cap.buildWebhookRequest({
  type: 'customer.subscription.updated',
  subscriptionId: capSubId,
})
const capWhEv = await cap.handleWebhookEvent({ headers: capWhReq.headers, rawBody: capWhReq.body })

// 3. Google Payments
const googleSub = {
  subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
  latestOrderId: 'GPA.1234',
  acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
  lineItems: [
    {
      productId: 'pro_monthly',
      expiryTime: new Date(futureMs).toISOString(),
      latestSuccessfulOrderId: 'GPA.1234',
      autoRenewingPlan: { autoRenewEnabled: true },
    },
  ],
}
const googleActive = payGoogle.isSubscriptionActive(googleSub)
const googleNorm = payGoogle.normalizeSubscription(googleSub, 'pro_monthly')

// 4. PayPal
process.env.PAYPAL_CLIENT_ID = 'pp-id'
process.env.PAYPAL_CLIENT_SECRET = 'pp-secret'
process.env.PAYPAL_BASE_URL = 'https://api-m.sandbox.paypal.com'
const ppSub = {
  id: 'I-SUB123',
  plan_id: 'P-PLAN1',
  status: 'ACTIVE',
  custom_id: 'u-pp',
  subscriber: { payer_id: 'PAYER1' },
  billing_info: { next_billing_time: new Date(futureMs).toISOString() },
}
const ppNorm = payPaypal.normalizeSubscription(ppSub)
const ppStatusMap = ['APPROVAL_PENDING', 'ACTIVE', 'SUSPENDED', 'CANCELLED', 'EXPIRED'].map((s) =>
  payPaypal.normalizeSubscriptionStatus(s),
)
const ppVerify = await withFetch(
  async (req) => {
    if (req.url.includes('/v1/oauth2/token'))
      return jsonResp(200, { access_token: 'pp-tok', expires_in: 3600 })
    if (req.url.includes('/v1/billing/subscriptions/I-SUB123')) return jsonResp(200, ppSub)
    if (req.url.includes('/v1/billing/plans/P-PLAN1'))
      return jsonResp(200, { id: 'P-PLAN1', product_id: 'PROD-1' })
    return jsonResp(404, {})
  },
  () => payPaypal.paymentProvider.verifySubscription('I-SUB123'),
)

// 5. RevenueCat
const rcSub = {
  expires_date: new Date(futureMs).toISOString(),
  purchase_date: new Date(pastMs).toISOString(),
  period_type: 'normal',
  store_transaction_id: 987654321,
}
const rcSubscriber = {
  entitlements: { pro: { product_identifier: 'pro_annual' } },
  subscriptions: { pro_annual: rcSub },
}
const rcFound = payRc.findSubscription(rcSubscriber, 'pro')
const rcNorm = payRc.normalizeSubscription('pro_annual', rcSub)
const rcSecret = 'rc-wh-secret'
const rcNowSec = Math.floor(Date.now() / 1000)
const rcBody = JSON.stringify({
  event: {
    type: 'RENEWAL',
    environment: 'PRODUCTION',
    original_transaction_id: 'tx-rc-1',
    original_app_user_id: 'u-rc-1',
    product_id: 'pro_annual',
    entitlement_ids: ['pro'],
    expiration_at_ms: futureMs,
  },
})
const rcSig = `t=${rcNowSec},v1=${crypto.createHmac('sha256', rcSecret).update(`${rcNowSec}.${rcBody}`).digest('hex')}`
process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET = rcSecret
delete process.env.REVENUECAT_WEBHOOK_AUTHORIZATION
const rcAuthOk = payRc.verifyWebhookSignature(rcBody, rcSig, rcSecret)
const rcWhEv = payRc.parseWebhookEvent(JSON.parse(rcBody))

// 6. Stripe normalization & status map
const stripeStatusMap = [
  'active',
  'canceled',
  'incomplete',
  'incomplete_expired',
  'past_due',
  'unpaid',
  'paused',
  'trialing',
].map((s) => payStripe.normalizeSubscriptionStatus(s))
const stripeSub = {
  id: 'sub_123',
  customer: 'cus_123',
  status: 'active',
  cancel_at_period_end: false,
  items: {
    data: [
      {
        price: { id: 'price_pro', product: 'prod_pro' },
        current_period_start: Math.floor(pastMs / 1000),
        current_period_end: Math.floor(futureMs / 1000),
      },
    ],
  },
}
const stripeNorm = payStripe.normalizeSubscription(stripeSub)

// 7. Billing routes defineTiers
const tierReg = billing.defineTiers([
  { id: 'free', name: 'Free', priceCents: 0, limits: { projects: 1 } },
  {
    id: 'pro',
    name: 'Pro',
    priceCents: 1200,
    interval: 'month',
    stripePriceId: 'price_pro',
    limits: { projects: 25 },
  },
])
const tierOrder = [
  tierReg.tierAtLeast('pro', 'free'),
  tierReg.tierAtLeast('free', 'pro'),
  tierReg.getTierById('pro')?.name,
]

console.log(
  JSON.stringify({
    futureMs,
    pastMs,
    apple: { appleResp, appleLatest, appleNorm, appleStatuses },
    capture: {
      checkoutUrl: capUp.checkoutUrl,
      subId: capSubId,
      verified: capVer,
      whEvent: capWhEv,
    },
    google: { googleSub, googleActive, googleNorm },
    paypal: { ppSub, ppNorm, ppStatusMap, ppVerify: ppVerify.result },
    revenuecat: {
      rcSubscriber,
      rcFoundProduct: rcFound?.productId,
      rcNorm,
      rcSecret,
      rcNowSec,
      rcBody,
      rcSig,
      rcAuthOk,
      rcWhEv,
    },
    stripe: { stripeStatusMap, stripeSub, stripeNorm },
    billing: { tierOrder },
  }),
)
