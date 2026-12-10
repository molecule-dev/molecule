import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, endpoint] = process.argv.slice(2)
assert.equal(new URL(endpoint).hostname, '127.0.0.1')
Object.assign(process.env, {
  AWS_ACCESS_KEY_ID: 'rust-ses-published-fixture',
  AWS_SECRET_ACCESS_KEY: 'rust-ses-published-signing-fixture',
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_SES_REGION: 'us-east-1',
  AWS_SES_ENDPOINT: endpoint,
  LOG_LEVEL: 'silent',
})

const { sendMail } = await import(pathToFileURL(module).href)
const result = await sendMail({
  from: { name: 'Rust Mail', address: 'rust-from@example.test' },
  to: 'rust-to@example.test',
  cc: 'rust-cc@example.test',
  bcc: 'rust-bcc@example.test',
  replyTo: 'rust-reply@example.test',
  subject: 'rust-mail-fixture',
  text: 'Rust text fixture',
  html: '<p>Rust HTML fixture</p>',
  attachments: [
    {
      filename: 'rust-fixture.txt',
      content: 'cnVzdC1hdHRhY2htZW50',
      contentType: 'text/plain',
      encoding: 'base64',
    },
  ],
})
process.stdout.write(JSON.stringify(result))
