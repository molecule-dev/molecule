import { bond } from '@molecule/api-bond'
import { createHmac } from 'node:crypto'
const now = 1780000000123
Date.now = () => now
for (const k of Object.keys(process.env))
  if (k.startsWith('STRIPE_') || k.startsWith('PAYMENTS_')) delete process.env[k]
Object.assign(process.env, {
  STRIPE_CONNECT_WEBHOOK_SECRET: 'fixture-connect',
  STRIPE_SECRET_KEY: 'fixture',
  STRIPE_WEBHOOK_SECRET: 'fixture-signing',
  APP_ORIGIN: 'https://app.example.test',
})
const config = await import('@molecule/api-config')
config.setProvider({ get: (k, d) => process.env[k] ?? d })
const diagnostics = []
for (const method of ['info', 'log', 'error', 'warn'])
  console[method] = (...args) => diagnostics.push([method, String(args[0])])
const pkg = await import('@molecule/api-payments-stripe')
const p = pkg.paymentProvider
let row
const rows = []
bond('paymentRecords', {
  findByUserId: async (user, provider) =>
    user === 'alice' && provider === 'stripe' && row.stored
      ? { data: { subscriptionId: 'sub_x', customerId: 'cus_x' } }
      : null,
})
pkg.getClient().getApiField('httpClient').makeRequest = async (
  host,
  port,
  path,
  method,
  headers,
  body,
) => {
  const params = Object.fromEntries(new URLSearchParams(body))
  const key = headers['Idempotency-Key']
  let response
  if (path.startsWith('/v1/subscriptions')) response = row.subscription
  else if (path.startsWith('/v1/checkout/sessions')) response = row.session
  else if (path.startsWith('/v1/billing_portal/sessions'))
    response = { id: 'portal', url: 'https://example.test/portal' }
  else if (path.startsWith('/v1/customers'))
    response = {
      id: 'cus_x',
      invoice_settings: row.i % 2 ? { default_payment_method: { id: 'pm_x' } } : {},
    }
  else if (path.startsWith('/v1/setup_intents'))
    response = { id: 'setup', client_secret: 'fixture' }
  else if (path.startsWith('/v1/payment_methods?'))
    response = { data: row.i % 3 ? [{ id: 'pm_x' }] : [] }
  else if (path.startsWith('/v1/payment_methods')) response = row.method
  else if (path.startsWith('/v1/invoiceitems'))
    response = { id: 'invoice', amount: Number(params.amount) }
  else if (path.startsWith('/v1/payment_intents')) response = row.intent
  else if (path.startsWith('/v1/accounts'))
    response = {
      id: 'acct',
      charges_enabled: row.i % 2 === 0,
      payouts_enabled: row.i % 3 === 0,
      requirements: row.i % 4 ? { currently_due: row.i % 5 ? ['email', 'phone'] : [] } : null,
      type: 'express',
    }
  else if (path === '/v1/account_links')
    response = { url: 'https://example.test/link', expires_at: 1780000000 }
  else if (path === '/v1/transfers')
    response = {
      id: 'transfer',
      currency: 'usd',
      amount: 101,
      destination: row.i % 2 ? 'acct' : { id: 'acct' },
      transfer_group: row.i % 3 ? 'group' : null,
    }
  else if (path === '/v1/payouts')
    response = {
      id: 'payout',
      amount: 102,
      currency: 'usd',
      status: 'pending',
      arrival_date: 1780000000,
    }
  else throw new Error(path)
  row.calls.push({
    account: headers['Stripe-Account'],
    method,
    path,
    params,
    response,
    ...(key && !key.startsWith('stripe-node-') ? { key } : {}),
    version: headers['Stripe-Version'],
  })
  return {
    getStatusCode: () => 200,
    getHeaders: () => ({}),
    getRawResponse: () => ({}),
    toJSON: async () => structuredClone(response),
  }
}
for (let i = 0; i < 180; i++) {
  const item = {
    id: 'item',
    quantity: 1,
    price: { id: 'price', product: 'prod' },
    current_period_start: 1780000000,
    current_period_end: i % 4 ? 1780001000 : 1779000000,
  }
  const subscription = {
    id: 'sub_x',
    status: [
      'active',
      'trialing',
      'incomplete',
      'unpaid',
      'paused',
      'past_due',
      'incomplete_expired',
      'canceled',
      'unknown',
    ][i % 9],
    customer: i % 2 ? 'cus_x' : { id: 'cus_x' },
    items: { data: i % 7 ? [item] : [] },
    cancel_at_period_end: i % 3 === 0,
    canceled_at: i % 4 ? null : 1700000000,
  }
  const session = {
    id: 'cs_x',
    subscription: i % 11 ? (i % 2 ? 'sub_x' : { id: 'sub_x' }) : null,
    url: i % 5 ? 'https://example.test/checkout' : null,
  }
  const method = {
    id: 'pm_x',
    customer: i % 2 ? 'cus_x' : { id: 'cus_x' },
    card: i % 4 ? { brand: 'visa', last4: '1111', exp_month: 1, exp_year: 2033 } : null,
  }
  const intent = {
    id: 'pi_x',
    status: ['succeeded', 'requires_action', 'canceled', 'processing'][i % 4],
    amount_received: i % 3 ? 128 : 0,
    last_payment_error: i % 2 ? { message: 'no', decline_code: 'no' } : null,
  }
  const quantity = i % 4
  row = { i, stored: i % 3 !== 0, calls: [], subscription, session, method, intent, quantity }
  row.normalized = pkg.normalizeSubscription(await pkg.getSubscription('sub_x'))
  row.verify = await p.verifySubscription(i % 2 ? 'cs_x' : 'sub_x')
  row.update = await p.updateSubscription({ userId: 'alice', newProductId: 'new', quantity })
  row.cancel = await p.cancelSubscription({ userId: 'alice' })
  row.portal = await p.createPortalSession({ userId: 'alice' })
  row.setup = await p.createSetupIntent({
    customerId: i % 3 ? 'cus_x' : undefined,
    metadata: { userId: 'alice' },
    idempotencyKey: 'test_key',
  })
  row.card = await p.getPaymentMethod('pm_x')
  row.detach = await p.detachPaymentMethod('pm_x')
  row.overage = await pkg.reportUsageOverage({
    customerId: 'cus_x',
    amountCents: 127.5,
    priceId: 'extra',
    description: 'new',
    metadata: { userId: 'alice' },
    idempotencyKey: 'usage',
  })
  row.charge = await pkg.chargeOffSession({
    customerId: 'cus_x',
    amountCents: 127.5,
    description: 'new',
    paymentMethodId: i % 5 ? undefined : 'pm_x',
    metadata: { userId: 'alice' },
    idempotencyKey: 'charge',
  })
  const type = [
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'customer.subscription.paused',
    'customer.subscription.resumed',
    'customer.subscription.pending_update_applied',
    'customer.subscription.pending_update_expired',
    'customer.subscription.trial_will_end',
    'customer.subscription.unknown',
    'other',
  ][i % 10]
  const payload = JSON.stringify({ type, data: { object: subscription } })
  const t = Math.floor(now / 1000) - (i % 7 === 0 ? 301 : 0)
  const sig =
    't=' +
    t +
    ',v1=' +
    createHmac('sha256', 'fixture-signing')
      .update(t + '.' + payload)
      .digest('hex') +
    (i % 11 ? '' : '0')
  row.payload = payload
  row.signature = sig
  row.event = await p.handleWebhookEvent({
    headers: { 'Stripe-Signature': [sig] },
    rawBody: Buffer.from(payload),
  })
  const opts = { metadata: { userId: 'alice' }, idempotencyKey: 'test_key' }
  row.account = await pkg.createConnectedAccount({
    ...opts,
    type: 'express',
    country: 'US',
    email: 'alice@example.test',
    businessProfile: {
      name: 'Alice',
      supportEmail: 'support@example.test',
      productDescription: 'example',
    },
  })
  row.link = await pkg.createAccountLink({
    accountId: 'acct',
    returnUrl: 'return',
    refreshUrl: 'refresh',
    type: 'account_onboarding',
    idempotencyKey: 'link',
  })
  row.transfer = await pkg.createTransfer({
    ...opts,
    amount: 101,
    currency: 'usd',
    destination: 'acct',
    sourceTransaction: 'source',
    transferGroup: 'group',
  })
  row.payout = await pkg.createPayout({
    ...opts,
    amount: 102,
    currency: 'usd',
    accountId: 'acct',
    method: 'standard',
  })
  row.status = await pkg.getAccountStatus('acct')
  row.connectPayload = JSON.stringify({
    type: [
      'account.updated',
      'payout.created',
      'transfer.created',
      'application_fee.refunded',
      'other',
    ][i % 5],
    data: { object: { id: 'resource', account: 'fallback' } },
  })
  const ts = Math.floor(now / 1000)
  row.connectHeaders = {
    'Stripe-Signature':
      't=' +
      ts +
      ',v1=' +
      createHmac('sha256', 'fixture-connect')
        .update(ts + '.' + row.connectPayload)
        .digest('hex'),
    ...(i % 2 ? { 'stripe-account': ['acct'] } : {}),
  }
  row.connect = pkg.processConnectWebhook(row.connectHeaders, row.connectPayload)
  rows.push(row)
}
process.stdout.write(JSON.stringify({ now, rows }))
