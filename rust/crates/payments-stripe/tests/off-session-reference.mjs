import { pathToFileURL } from 'node:url'

const [, , module, port] = process.argv
const fixtureKey = 'sk_test_rust_fixture'
process.env.STRIPE_SECRET_KEY = fixtureKey
const { chargeOffSession, getClient } = await import(pathToFileURL(module).href)
const client = getClient()
const loopback = new client.constructor(fixtureKey, {
  host: '127.0.0.1',
  port: Number(port),
  protocol: 'http',
  maxNetworkRetries: 0,
  timeout: 3000,
})
client.customers = loopback.customers
client.paymentMethods = loopback.paymentMethods
client.paymentIntents = loopback.paymentIntents
const scenarios = [
  ['cus_rust_fixture', 'pm_rust_settled', 'rust-settled'],
  ['cus_rust_default', undefined, 'rust-default'],
  ['cus_rust_fallback', undefined, 'rust-fallback'],
  ['cus_rust_no_card', undefined, 'rust-no-card'],
]
const results = []
for (const [customerId, paymentMethodId, key] of scenarios) {
  results.push(
    await chargeOffSession({
      customerId,
      paymentMethodId,
      amountCents: 650,
      description: 'Rust fixture payment',
      metadata: { 'rust-scope': key },
      idempotencyKey: key,
    }),
  )
}
process.stdout.write(JSON.stringify(results))
