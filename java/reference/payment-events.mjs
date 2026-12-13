import {
  createPaymentsCaptureProvider,
  PaymentsCaptureLedger,
  signCaptureWebhookPayload,
} from '@molecule/api-payments-capture'
const now = 1780000000123,
  secret = 'test only'
const provider = createPaymentsCaptureProvider({
  ledger: new PaymentsCaptureLedger(),
  webhookSecret: secret,
  now: () => now,
})
const rows = []
for (const name of [
  'created',
  'resumed',
  'updated',
  'deleted',
  'paused',
  'pending_update_expired',
  'pending_update_applied',
  'trial_will_end',
  'other',
  'invoice.paid',
]) {
  for (const [i, status] of [
    'active',
    'canceled',
    'incomplete',
    'incomplete_expired',
    'past_due',
    'paused',
    'trialing',
    'unpaid',
    'other',
    null,
  ].entries()) {
    const type = name.includes('.') ? name : 'customer.subscription.' + name
    const object = {
      status,
      customer: 'user-é',
      canceled_at: i % 3 === 0 ? now : null,
      cancel_at_period_end: i % 2 === 0,
      current_period_end: 1780000001,
      ...(i % 4
        ? {
            items: {
              data: [
                {
                  price: { id: 'price', product: 'pro' },
                  current_period_end: i % 2 ? 1780000003 : 0,
                },
              ],
            },
          }
        : {}),
    }
    const payload = JSON.stringify({ type, data: { object } })
    for (const drift of [-301, -300, 0, 300, 301]) {
      const ts = Math.floor(now / 1000) + drift
      const signed = signCaptureWebhookPayload(payload, secret, ts)
      for (const signature of [signed, signed + 'a', 'v1=invalid,' + signed, undefined]) {
        const event = await provider.handleWebhookEvent({
          rawBody: payload,
          headers: { 'stripe-signature': signature },
        })
        rows.push({ payload, ts, signed, signature, event })
      }
    }
  }
}
console.log(JSON.stringify({ now, secret, rows }))
