import { createHmac } from 'node:crypto'
const now = 1780000000123
Date.now = () => now
for (const k of Object.keys(process.env)) if (k.startsWith('REVENUECAT_')) delete process.env[k]
Object.assign(process.env, {
  REVENUECAT_ALLOW_SANDBOX: 'false',
  REVENUECAT_SECRET_API_KEY: 'demo-only',
  REVENUECAT_WEBHOOK_AUTHORIZATION: 'test',
  REVENUECAT_WEBHOOK_SIGNING_SECRET: 'test signing',
})
const config = await import('@molecule/api-config')
config.setProvider({ get: (key, fallback) => process.env[key] ?? fallback })
const diagnostics = []
for (const method of ['info', 'log', 'error', 'warn'])
  console[method] = (...args) => diagnostics.push([method, String(args[0])])
const pkg = await import('@molecule/api-payments-revenuecat')
let row
const cases = [],
  events = []
globalThis.fetch = async (url, options) => {
  row.url = String(url)
  row.method = options.method
  row.headers = options.headers
  return new Response(JSON.stringify(row.body), {
    status: row.status,
    headers: { 'content-type': 'application/json' },
  })
}
const iso = (ms) => new Date(ms).toISOString()
for (let n = 0; n < 128; n++) {
  const s = {
    purchase_date: iso(now - 100000),
    expires_date: n % 4 === 0 ? null : iso(now + (n % 2 ? 1000 : -1000)),
    grace_period_expires_date: n % 3 ? null : iso(now + 20000),
    store_transaction_id: n % 5 ? 12345 : '',
    is_sandbox: n % 11 === 0,
    refunded_at: n % 7 ? null : iso(now - 100),
    unsubscribe_detected_at: n % 6 ? null : iso(now - 100),
    period_type: n % 8 === 1 ? 'Trial' : 'normal',
    auto_resume_date: n % 13 ? null : iso(now + 100),
    billing_issues_detected_at: n % 17 ? null : iso(now - 200),
  }
  const subscriber = {
    original_app_user_id: n % 2 ? 'orig' : undefined,
    subscriptions: { basic: s, other: { expires_date: iso(now - 10000) } },
    entitlements: {
      pro: { product_identifier: 'basic' },
      missing: { product_identifier: 'nonexistent' },
    },
  }
  const identifier = ['pro', 'basic', 'missing', 'other', 'unknown'][n % 5]
  const receipt = 'user +/é!' + n
  row = {
    s,
    subscriber,
    identifier,
    receipt,
    body: n % 29 ? { subscriber } : {},
    status: n % 31 ? 200 : 401,
    match: pkg.findSubscription(subscriber, identifier),
    latest: pkg.getLatestSubscription(subscriber),
    normalized: pkg.normalizeSubscription('basic', s),
  }
  row.result = await pkg.paymentProvider.verifyReceipt(receipt, identifier)
  cases.push(row)
}
for (const type of [
  'CANCELLATION',
  'INITIAL_PURCHASE',
  'NON_RENEWING_PURCHASE',
  'RENEWAL',
  'UNCANCELLATION',
  'PRODUCT_CHANGE',
  'SUBSCRIPTION_EXTENDED',
  'REFUND_REVERSED',
  'TEMPORARY_ENTITLEMENT_GRANT',
  'EXPIRATION',
  'SUBSCRIPTION_PAUSED',
  'BILLING_ISSUE',
  'TRANSFER',
  'INVOICE_ISSUANCE',
  'SUBSCRIBER_ALIAS',
  'EXPERIMENT_ENROLLMENT',
  'VIRTUAL_CURRENCY_TRANSACTION',
  'TEST',
  'CUSTOM',
])
  for (let n = 0; n < 10; n++) {
    const event = {
      type,
      app_user_id: 'alias',
      original_app_user_id: n % 3 ? 'orig' : undefined,
      product_id: 'basic',
      entitlement_ids: ['pro'],
      expiration_at_ms: n % 4 ? now + (n % 2 ? 1 : -1) : null,
      cancel_reason: n % 2 ? 'CUSTOMER_SUPPORT' : 'OTHER',
      period_type: n % 3 ? 'TRIAL' : 'normal',
      environment: n === 7 ? 'SANDBOX' : 'PRODUCTION',
    }
    const rawBody = JSON.stringify({ event })
    const ts = Math.floor(now / 1000) + (n === 8 ? -300 : n === 6 ? 300 : 0)
    const sig = createHmac('sha256', 'test signing')
      .update(ts + '.' + rawBody)
      .digest('hex')
    const headers = {
      Authorization: n === 9 ? 'invalid' : 'test',
      'X-Revenuecat-Webhook-Signature': 't=' + ts + ',v1=' + sig + (n === 5 ? 'a' : ''),
    }
    const result = await pkg.paymentProvider.handleWebhookEvent({ rawBody, headers })
    events.push({
      rawBody,
      headers,
      result,
      parsed: pkg.parseWebhookEvent({ event }, now),
      type: pkg.mapEventType(event),
      status: pkg.mapEventStatus(event, now),
    })
  }
process.stdout.write(JSON.stringify({ now, cases, events, diagnostics }))
