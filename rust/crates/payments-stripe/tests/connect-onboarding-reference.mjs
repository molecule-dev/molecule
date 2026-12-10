import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [, , module, port] = process.argv
const require = createRequire(pathToFileURL(module))
const Stripe = require('stripe')
const fixtureKey = 'sk_test_rust_fixture'
process.env.STRIPE_SECRET_KEY = fixtureKey
const { createConnectedAccount, createAccountLink, getClient } = await import(
  pathToFileURL(module).href
)
const loopback = new Stripe(fixtureKey, {
  host: '127.0.0.1',
  port: Number(port),
  protocol: 'http',
  maxNetworkRetries: 0,
  timeout: 3000,
})
const client = getClient()
client.accounts = loopback.accounts
client.accountLinks = loopback.accountLinks
const account = await createConnectedAccount({
  type: 'express',
  country: 'US',
  email: 'rust-seller@example.test',
  businessProfile: {
    name: 'Rust fixture shop',
    url: 'https://rust-fixture.example.test/',
    productDescription: 'Sample books & prints',
    supportEmail: 'rust-support@example.test',
    mcc: '5942',
  },
  metadata: { 'rust-scope': 'rust-onboarding' },
  idempotencyKey: 'rust-account-fixture',
})
const results = [account]
for (const suffix of ['onboarding', 'update']) {
  results.push(
    await createAccountLink({
      accountId: account.id,
      returnUrl: 'https://rust-fixture.example.test/return?ref=rust',
      refreshUrl: 'https://rust-fixture.example.test/refresh',
      type: `account_${suffix}`,
      idempotencyKey: `rust-link-${suffix}`,
    }),
  )
}
process.stdout.write(JSON.stringify(results))
