import { auth } from '@googleapis/androidpublisher'
import * as p from '@molecule/api-payments-google'
process.env.GOOGLE_API_SERVICE_KEY_OBJECT = '{}'
process.env.GOOGLE_PLAY_PACKAGE_NAME = 'app.test'
const now = 1780000000123
Date.now = () => now
const diagnostics = []
for (const method of ['info', 'log', 'error', 'warn'])
  console[method] = (...args) => diagnostics.push([method, String(args[0])])
const rows = []
let row
auth.JWT.prototype.request = async (opts) => {
  const url = String(opts.url)
  row.calls.push({ method: opts.method, url })
  return { data: url.includes('/products/') ? row.purchase : row.subscription }
}
for (let n = 0; n < 240; n++) {
  const token = 'a +/b=' + n
  const product = 'sku'
  const state = [
    'ACTIVE',
    'IN_GRACE_PERIOD',
    'PENDING',
    'PAUSED',
    'ON_HOLD',
    'CANCELED',
    'EXPIRED',
    'UNKNOWN',
  ][n % 8]
  const subscription = {
    subscriptionState: 'SUBSCRIPTION_STATE_' + state,
    startTime: new Date(now - 3000).toISOString(),
    latestOrderId: n % 5 ? 'fallback' : undefined,
    acknowledgementState:
      n % 3 ? 'ACKNOWLEDGEMENT_STATE_PENDING' : 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    lineItems: [
      {
        productId: n % 11 ? 'sku' : 'other',
        expiryTime: n % 7 ? new Date(now + (n % 3 ? 3456 : -3000)).toISOString() : undefined,
        latestSuccessfulOrderId: n % 4 ? 'order' : undefined,
        autoRenewingPlan: { autoRenewEnabled: n % 2 === 0 },
      },
    ],
  }
  const purchase = { orderId: 'payment', purchaseState: n % 2, acknowledgementState: n % 3 }
  const data = { packageName: n % 17 ? 'app.test' : 'wrong' }
  if (n < 160)
    data.subscriptionNotification = {
      notificationType: n % 14,
      purchaseToken: token,
      subscriptionId: product,
    }
  else if (n < 215)
    data.oneTimeProductNotification = {
      notificationType: (n % 2) + 1,
      purchaseToken: token,
      sku: product,
    }
  else if (n < 225) data.voidedPurchaseNotification = { purchaseToken: token, orderId: 'old' }
  else if (n < 230) data.testNotification = {}
  else
    data.subscriptionNotification = {
      notificationType: '1',
      purchaseToken: token,
      subscriptionId: product,
    }
  const body = {
    message: { data: n % 2 ? data : Buffer.from(JSON.stringify(data)).toString('base64') },
  }
  row = {
    token,
    product,
    subscription,
    purchase,
    body,
    calls: [],
    normalized: p.normalizeSubscription(subscription, product),
  }
  row.verified = await p.paymentProvider.verifyPurchase(token, product)
  row.notification = await p.paymentProvider.parseNotification(body)
  rows.push(row)
}
process.stdout.write(JSON.stringify({ now, rows, diagnostics }))
