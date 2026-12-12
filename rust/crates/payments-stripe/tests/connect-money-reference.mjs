import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [, , module, port] = process.argv
const require = createRequire(pathToFileURL(module))
const Stripe = require('stripe')
const fixtureKey = 'sk_test_rust_fixture'
process.env.STRIPE_SECRET_KEY = fixtureKey
const { createPayout, createTransfer, getClient } = await import(pathToFileURL(module).href)
const loopback = new Stripe(fixtureKey, {
  host: '127.0.0.1',
  port: Number(port),
  protocol: 'http',
  maxNetworkRetries: 0,
  timeout: 3000,
})
const client = getClient()
client.transfers = loopback.transfers
client.payouts = loopback.payouts
const metadata = { 'rust-scope': 'rust-connect-money-fixture' }
const results = []
for (const sourceTransaction of [undefined, 'ch_rust_source']) {
  results.push(
    await createTransfer({
      amount: 1540,
      currency: 'usd',
      destination: 'acct_rust_fixture',
      sourceTransaction,
      transferGroup: sourceTransaction ? 'rust-transfer-group' : undefined,
      metadata,
      idempotencyKey: sourceTransaction ? 'rust-transfer-charge' : 'rust-transfer',
    }),
  )
}
for (const method of [undefined, 'instant']) {
  results.push(
    await createPayout({
      accountId: 'acct_rust_fixture',
      amount: 1320,
      currency: 'usd',
      method,
      metadata,
      idempotencyKey: method ? 'rust-payout-instant' : 'rust-payout',
    }),
  )
}
process.stdout.write(JSON.stringify(results))
