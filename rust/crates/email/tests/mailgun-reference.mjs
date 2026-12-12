import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [entry, origin] = process.argv.slice(2)
assert.equal(new URL(origin).hostname, '127.0.0.1')
Object.assign(process.env, {
  MAILGUN_API_HOST: origin,
  MAILGUN_API_KEY: 'rust-mailgun-fixture',
  MAILGUN_DOMAIN: 'sandbox-rust.mailgun.org',
  MAILGUN_TIMEOUT_MS: '2000',
  LOG_LEVEL: 'silent',
})
const { sendMail } = await import(pathToFileURL(entry))
const message = {
  from: { address: 'rust-sender@example.test', name: 'Rust Sender' },
  to: [{ address: 'rust-to@example.test', name: 'Rust, Recipient' }],
  cc: 'rust-cc@example.test',
  bcc: 'rust-bcc@example.test',
  replyTo: 'rust-reply@example.test',
  subject: 'rust sandbox reminder',
  text: 'rust fixture text',
  attachments: [{ filename: 'rust-attachment.txt', content: 'rust attachment fixture' }],
}
const delivered = await sendMail(message)
const synthetic = await sendMail({ ...message, subject: 'rust sandbox refusal' })
assert.match(synthetic.messageId, /^<sandbox-.+@sandbox-rust\.mailgun\.org>$/u)
delete synthetic.messageId
const invalid = await sendMail({ ...message, subject: 'rust subject\ninvalid' }).then(
  () => false,
  (error) => error instanceof TypeError,
)
process.stdout.write(JSON.stringify({ delivered, synthetic, invalid }))
