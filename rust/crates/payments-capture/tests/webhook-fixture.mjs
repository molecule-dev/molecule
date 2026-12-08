import {
  parseCaptureWebhookEvent,
  signCaptureWebhookPayload,
  verifyCaptureWebhookSignature,
} from '../../../../packages/api/bonds/payments/capture/src/webhook.ts'

const { raw, signature, secret, now } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
const parsed = JSON.parse(raw)
const alternate = JSON.stringify({ ...parsed, id: 'rust-capture-node-fixture' }, null, 2)
process.stdout.write(
  JSON.stringify({
    verifies: verifyCaptureWebhookSignature(raw, signature, secret, { now }),
    result: parseCaptureWebhookEvent(parsed),
    alternate,
    alternateSignature: signCaptureWebhookPayload(alternate, secret, Math.floor(now / 1000)),
  }),
)
