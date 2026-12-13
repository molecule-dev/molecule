import { randomBytes } from 'node:crypto'
import {
  CAPTURE_SIGNATURE_HEADER,
  DEFAULT_CAPTURE_WEBHOOK_SECRET,
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  mapCaptureEventType,
  normalizeCaptureStatus,
  parseCaptureWebhookEvent,
  signCaptureWebhookPayload,
  verifyCaptureWebhookSignature,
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

// toleranceSeconds: 0 disables replay window checks for valid signatures (still rejects bad signatures)
const zeroTolerance = [
  {
    delta: 999999,
    signature: header,
    ok: verifyCaptureWebhookSignature(payload, header, secret, {
      toleranceSeconds: 0,
      now: (now + 999999) * 1000,
    }),
  },
  {
    delta: -999999,
    signature: header,
    ok: verifyCaptureWebhookSignature(payload, header, secret, {
      toleranceSeconds: 0,
      now: (now - 999999) * 1000,
    }),
  },
  {
    delta: 999999,
    signature: header + 'x',
    ok: verifyCaptureWebhookSignature(payload, header + 'x', secret, {
      toleranceSeconds: 0,
      now: (now + 999999) * 1000,
    }),
  },
]

const eventTypeInputs = [
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.resumed',
  'customer.subscription.pending_update_applied',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.pending_update_expired',
  'customer.subscription.trial_will_end',
  'customer.subscription.custom',
  'checkout.session.completed',
]
const statusInputs = [
  'active',
  'canceled',
  'incomplete',
  'incomplete_expired',
  'past_due',
  'paused',
  'trialing',
  'unpaid',
  'mystery',
  null,
]

process.stdout.write(
  JSON.stringify({
    constants: {
      header: CAPTURE_SIGNATURE_HEADER,
      defaultSecret: DEFAULT_CAPTURE_WEBHOOK_SECRET,
      defaultToleranceSeconds: DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    },
    secret,
    now,
    rows,
    checks,
    zeroTolerance,
    eventTypeMap: eventTypeInputs.map((t) => ({ input: t, output: mapCaptureEventType(t) })),
    statusMap: statusInputs.map((s) => ({
      input: s,
      output: normalizeCaptureStatus(s ?? undefined),
    })),
  }),
)
