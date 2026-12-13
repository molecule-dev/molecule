import { bond } from '@molecule/api-bond'
const now = 1780000000123
Date.now = () => now
for (const k of Object.keys(process.env))
  if (k.startsWith('PAYPAL_') || k.startsWith('PAYMENTS_')) delete process.env[k]
Object.assign(process.env, {
  PAYPAL_CLIENT_ID: 'test',
  PAYPAL_CLIENT_SECRET: 'fixture',
  PAYPAL_WEBHOOK_ID: 'example',
  APP_ORIGIN: 'https://app.example.test',
})
const config = await import('@molecule/api-config')
config.setProvider({ get: (k, d) => process.env[k] ?? d })
const diagnostics = []
for (const method of ['info', 'log', 'error', 'warn'])
  console[method] = (...args) => diagnostics.push([method, String(args[0])])
const pkg = await import('@molecule/api-payments-paypal')
const p = pkg.paymentProvider
let row
const rows = []
bond('paymentRecords', {
  findByUserId: async (user, provider) =>
    user === 'alice' && provider === 'paypal' && row.stored
      ? { data: { subscriptionId: row.subscription.id } }
      : null,
})
globalThis.fetch = async (url, { method, headers, body }) => {
  const path = new URL(url).pathname
  let response,
    status = 200
  if (path === '/v1/oauth2/token') response = { access_token: 'fixture', expires_in: 3600 }
  else if (path.includes('/verify-webhook-signature'))
    response = { verification_status: row.valid ? 'SUCCESS' : 'FAILURE' }
  else if (path.endsWith('/cancel')) status = 204
  else if (path.includes('/billing/plans')) {
    response = row.plan
    if (row.failPlan) {
      response = { message: 'Unknown', name: 'NOT_FOUND', debug_id: 'sample' }
      status = 404
    }
  } else if (path.includes('/checkout/orders'))
    response = path.endsWith('/capture') ? { ...row.order, status: 'COMPLETED' } : row.order
  else if (path.includes('/catalogs/products')) response = { id: 'created' }
  else response = row.subscription
  row.calls.push({
    url,
    method,
    headers,
    body: path === '/v1/oauth2/token' ? body : body ? JSON.parse(body) : undefined,
    status,
    response,
  })
  return new Response(JSON.stringify(response), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
const headers = {
  'PayPal-Transmission-Id': ['id', 'unused'],
  'paypal-transmission-time': 'date',
  'paypal-transmission-sig': 'sig',
  'paypal-cert-url': 'https://example.test/key',
  'paypal-auth-algo': 'SHA256withRSA',
}
for (let i = 0; i < 196; i++) {
  const links =
    i % 3
      ? [
          { rel: 'self', href: 'self' },
          { rel: 'approve', href: 'https://example.test/approve' },
        ]
      : []
  const plan = { id: 'P-/ ä', product_id: 'prod' }
  const subscription = {
    id: 'I-1/ ?é',
    plan_id: plan.id,
    status: ['APPROVAL_PENDING', 'APPROVED', 'ACTIVE', 'SUSPENDED', 'CANCELLED', 'EXPIRED', 'TEST'][
      i % 7
    ],
    subscriber: i % 4 ? { payer_id: 'buyer' } : undefined,
    custom_id: i % 5 ? 'alice' : undefined,
    billing_info:
      i % 3
        ? { next_billing_time: new Date(now + (i % 2 ? -1 : 1) * 86400000).toISOString() }
        : undefined,
    status_update_time: i % 2 ? new Date(now - 100000).toISOString() : undefined,
    create_time: new Date(now - 200000).toISOString(),
    links,
  }
  const order = {
    id: 'order +',
    status: ['APPROVED', 'COMPLETED', 'VOIDED', 'CREATED'][i % 4],
    payer: i % 3 ? { payer_id: 'buyer' } : undefined,
    purchase_units: [
      {
        custom_id: i % 5 ? 'alice' : undefined,
        reference_id: i % 3 ? 'price' : undefined,
        payments: i % 7 ? { captures: [{ id: 'captured' }] } : undefined,
      },
    ],
    links,
  }
  const event_type = [
    'BILLING.SUBSCRIPTION.CREATED',
    'BILLING.SUBSCRIPTION.ACTIVATED',
    'BILLING.SUBSCRIPTION.UPDATED',
    'BILLING.SUBSCRIPTION.RE-ACTIVATED',
    'BILLING.SUBSCRIPTION.CANCELLED',
    'BILLING.SUBSCRIPTION.SUSPENDED',
    'BILLING.SUBSCRIPTION.EXPIRED',
    'PAYMENT.SALE.REFUNDED',
    'PAYMENT.SALE.COMPLETED',
    'PAYMENT.SALE.REVERSED',
    'OTHER',
  ][i % 11]
  const event = {
    event_type,
    resource: { ...subscription, billing_agreement_id: i % 3 ? subscription.id : undefined },
  }
  const quantity = 1 + (i % 4)
  row = {
    i,
    valid: i % 4 !== 0,
    stored: i % 2 === 0,
    failPlan: i % 8 === 0,
    calls: [],
    plan,
    subscription,
    order,
    event,
    quantity,
    normalized: pkg.normalizeSubscription(subscription, plan),
  }
  row.subscriptionResult = await p.verifySubscription(subscription.id)
  row.orderResult = await p.verifySubscription(order.id)
  row.webhook = await p.handleWebhookEvent({ headers, rawBody: Buffer.from(JSON.stringify(event)) })
  row.update = await p.updateSubscription({ userId: 'alice', newProductId: plan.id, quantity })
  row.cancel = await p.cancelSubscription({ userId: 'alice' })
  row.created = await pkg.createProduct({ name: 'item', description: 'new' })
  if (!row.failPlan)
    row.planId = await pkg.createPlan({
      productId: 'prod',
      name: 'item',
      interval: 'MONTH',
      price: '12.00',
    })
  row.purchase = await pkg.createOrder({
    amount: '2.00',
    customId: 'alice',
    referenceId: 'sku',
    returnUrl: 'return',
    cancelUrl: 'cancel',
    idempotencyKey: 'fixture',
  })
  rows.push(row)
}
process.stdout.write(JSON.stringify({ now, headers, rows }))
