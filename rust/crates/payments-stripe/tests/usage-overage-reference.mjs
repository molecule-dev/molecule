import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [, , module, port] = process.argv
const require = createRequire(pathToFileURL(module))
const Stripe = require('stripe')
const fixtureKey = 'sk_test_rust_fixture'
process.env.STRIPE_SECRET_KEY = fixtureKey
const { getClient, reportUsageOverage } = await import(pathToFileURL(module).href)
const loopback = new Stripe(fixtureKey, {
  host: '127.0.0.1',
  port: Number(port),
  protocol: 'http',
  maxNetworkRetries: 0,
  timeout: 3000,
})
getClient().invoiceItems = loopback.invoiceItems
const results = []
for (const attached of [false, true]) {
  results.push(
    await reportUsageOverage({
      customerId: 'cus_rust_fixture',
      amountCents: 424,
      currency: attached ? 'eur' : undefined,
      priceId: 'price_rust_overage',
      subscriptionId: attached ? 'sub_rust_fixture' : undefined,
      description: attached ? 'Rust fixture usage' : undefined,
      metadata: { 'rust-period': 'rust-2026-12', overagePriceId: 'rust-ignored' },
      idempotencyKey: attached ? 'rust-period-subscription' : 'rust-period-customer',
    }),
  )
}
process.stdout.write(JSON.stringify(results))
