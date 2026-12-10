import { pathToFileURL } from 'node:url'

const [, , module, port] = process.argv
const fixtureKey = 'sk_test_rust_fixture'
process.env.STRIPE_SECRET_KEY = fixtureKey
const { getClient, updateSubscription } = await import(pathToFileURL(module).href)
const client = getClient()
const loopback = new client.constructor(fixtureKey, {
  host: '127.0.0.1',
  port: Number(port),
  protocol: 'http',
  maxNetworkRetries: 0,
  timeout: 3000,
})
client.subscriptions = loopback.subscriptions
const updated = await updateSubscription('sub_rust_fixture', {
  items: [
    { id: 'si_rust_fixture', price: 'price_rust_subsequent', quantity: 7 },
    { id: 'si_rust_seats', price: 'price_rust_seats' },
  ],
  cancel_at_period_end: false,
  proration_behavior: 'create_prorations',
  payment_behavior: 'pending_if_incomplete',
})
process.stdout.write(JSON.stringify(updated))
