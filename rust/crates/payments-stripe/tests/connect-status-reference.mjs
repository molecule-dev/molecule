import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [, , module, port, ...ids] = process.argv
const require = createRequire(pathToFileURL(module))
const Stripe = require('stripe')
const fixtureKey = 'sk_test_rust_fixture'
process.env.STRIPE_SECRET_KEY = fixtureKey
const { getClient, getAccountStatus } = await import(pathToFileURL(module).href)
const loopback = new Stripe(fixtureKey, {
  host: '127.0.0.1',
  port: Number(port),
  protocol: 'http',
  maxNetworkRetries: 0,
  timeout: 3000,
})
getClient().accounts = loopback.accounts
const results = []
for (const id of ids) results.push(await getAccountStatus(id))
process.stdout.write(JSON.stringify(results))
