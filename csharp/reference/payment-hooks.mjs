import { randomBytes } from 'node:crypto'
import {
  signCaptureWebhookPayload,
  verifyCaptureWebhookSignature,
  parseCaptureWebhookEvent,
} from '@molecule/api-payments-capture'
const secret = randomBytes(32).toString('hex')
const now = 1700000000
const rows = []
for (const action of [
  'created',
  'updated',
  'resumed',
  'pending_update_applied',
  'deleted',
  'paused',
  'pending_update_expired',
  'trial_will_end',
  'other',
  'checkout',
]) {
  for (const status of [
    'active',
    'canceled',
    'incomplete',
    'incomplete_expired',
    'past_due',
    'paused',
    'trialing',
    'unpaid',
    'other',
    undefined,
  ]) {
    const object = {
      customer: 'c',
      status,
      current_period_end: now,
      cancel_at_period_end: status === 'paused',
      items: {
        data: [
          { price: { id: 'price', product: 'product' }, current_period_end: status ? now + 1 : 0 },
        ],
      },
    }
    const event = {
      type:
        action === 'checkout' ? 'checkout.session.completed' : 'customer.subscription.' + action,
      data: { object },
    }
    const payload = JSON.stringify(event)
    const header = signCaptureWebhookPayload(payload, secret, now)
    rows.push({ payload, header, result: parseCaptureWebhookEvent(event) })
  }
}
const { payload, header } = rows[0]
const checks = []
for (const delta of [-301, -300, 0, 300, 301]) {
  for (const signature of [
    header,
    'v1=invalid,' + header,
    header + ',t=oops',
    header + 'x',
    '',
    header.replace('v1', 'v0'),
  ]) {
    checks.push({
      signature,
      delta,
      ok: verifyCaptureWebhookSignature(payload, signature, secret, { now: (now + delta) * 1000 }),
    })
  }
}
process.stdout.write(JSON.stringify({ secret, now, rows, checks }))
