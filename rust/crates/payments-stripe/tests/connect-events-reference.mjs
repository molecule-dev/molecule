import { pathToFileURL } from 'node:url'

const [, , module] = process.argv
const { secret, now, cases } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
process.env.STRIPE_SECRET_KEY = 'sk_test_rust_fixture'
process.env.STRIPE_WEBHOOK_SECRET = secret
Date.now = () => now * 1000
const { processConnectWebhook } = await import(pathToFileURL(module).href)
const events = cases.map(({ body, signature, routing }) =>
  processConnectWebhook(
    {
      'stripe-signature': [signature],
      ...(routing && { 'stripe-account': [routing] }),
    },
    body,
  ),
)
process.stdout.write(JSON.stringify(events))
