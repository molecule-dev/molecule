import { setClient } from '@molecule/api-http'
const diagnostics = []
for (const method of ['info', 'log', 'error', 'warn'])
  console[method] = (...args) => diagnostics.push([method, String(args[0])])
Object.assign(process.env, { APPLE_SHARED_SECRET: 'demo only', APPLE_IAP_BUNDLE_ID: 'demo.test' })
const pkg = await import('@molecule/api-payments-apple')
const now = 1780000000123
Date.now = () => now
let row
setClient({
  async post(url, body) {
    row.requests.push({ url, body })
    return { data: url.includes('sandbox') ? row.body : row.initial }
  },
})
const rows = []
for (const allow of [false, true])
  for (let n = 0; n < 96; n++) {
    process.env.APPLE_ALLOW_SANDBOX_RECEIPTS = String(allow)
    const s = {
      product_id: 'pro',
      original_transaction_id: 'order-' + n,
      expires_date_ms: n % 7 === 0 ? 'invalid' : String(now + (n % 4 === 0 ? -10 : 500)),
      purchase_date_ms: String(now - 100000),
      is_trial_period: String(n % 3 === 0),
      cancellation_date_ms: n % 5 ? undefined : String(now - 120),
    }
    const list = [{ ...s, expires_date_ms: '0' }, s, { expires_date_ms: 'invalid' }]
    const body = {
      status: n % 13 ? 0 : 21003,
      environment: n % 11 ? 'Production' : 'Sandbox',
      receipt: { bundle_id: n % 17 ? 'demo.test' : 'wrong', in_app: list },
      latest_receipt_info: n % 3 ? list : undefined,
      pending_renewal_info: [
        {
          original_transaction_id: s.original_transaction_id,
          auto_renew_status: ['0', '1', undefined][n % 3],
        },
      ],
    }
    const product = n % 8 ? 'pro' : 'other'
    const notification = {
      notification_type: [
        'INITIAL_BUY',
        'DID_RENEW',
        'REFUND',
        'CANCEL',
        'EXPIRED',
        'TEST',
        'OTHER',
        'REVOKE',
        'DID_FAIL_TO_RENEW',
      ][n % 9],
      unified_receipt: { latest_receipt: 'test' },
    }
    row = {
      allow,
      initial: n % 6 ? body : { status: 21007 },
      body,
      requests: [],
      product,
      notification,
      s,
      normalized: pkg.normalizeSubscription(s, body),
      latest: pkg.getLatestSubscription(body),
    }
    row.receipt = await pkg.paymentProvider.verifyReceipt('test', product)
    row.result = await pkg.paymentProvider.parseNotification(notification)
    rows.push(row)
  }
const statuses = Array.from({ length: 15 }, (_, i) => pkg.describeAppleStatus(21000 + i))
process.stdout.write(JSON.stringify({ now, rows, statuses, diagnostics }))
