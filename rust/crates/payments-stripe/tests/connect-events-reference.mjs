import { pathToFileURL } from 'node:url'

const [, , module] = process.argv
const { secret, now, cases, subscription } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
process.env.STRIPE_SECRET_KEY = 'sk_test_rust_fixture'
process.env.STRIPE_WEBHOOK_SECRET = secret
Date.now = () => now * 1000
const { paymentProvider, processConnectWebhook } = await import(pathToFileURL(module).href)
const events = await Promise.all(
  cases.map(({ body, signature, routing }) => {
    const headers = {
      'stripe-signature': [signature],
      ...(routing && { 'stripe-account': [routing] }),
    }
    return subscription
      ? paymentProvider.handleWebhookEvent({ rawBody: body, headers })
      : processConnectWebhook(headers, body)
  }),
)
process.stdout.write(JSON.stringify(events))
