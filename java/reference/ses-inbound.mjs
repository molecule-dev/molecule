import { createSign } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { provider, buildSnsCanonicalString } from '@molecule/api-emails-inbound-ses'
import { setTransport } from '@molecule/api-emails'
const key = execFileSync('openssl', ['genrsa', '2048'])
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const temp = mkdtempSync(join(tmpdir(), 'sns-fixture-'))
const keyFile = join(temp, 'test.key')
let cert
try {
  writeFileSync(keyFile, key, { mode: 0o600 })
  cert = execFileSync('openssl', [
    'req',
    '-x509',
    '-new',
    '-key',
    keyFile,
    '-days',
    '1',
    '-subj',
    '/CN=fixture',
  ]).toString()
} finally {
  rmSync(temp, { recursive: true, force: true })
}
const calls = []
globalThis.fetch = async (url) => {
  calls.push(url)
  return new Response(cert)
}
let sent
setTransport({
  async sendMail(msg) {
    sent = msg
    return { messageId: 'reply-id' }
  },
})
const arn = 'arn:aws:sns:us-west-2:123456789012:fixture'
const url = 'https://sns.us-west-2.amazonaws.com/SimpleNotificationService-test.pem'
const cases = []
for (let i = 0; i < 96; i++) {
  const commonHeaders = {
    from: ['from@example.test'],
    to: ['to@example.test'],
    cc: ['cc@example.test'],
    messageId: '<message@example.test>',
    inReplyTo: '<previous>',
    references: '<a> <b>',
    subject: 'test ' + i,
  }
  const mail = {
    timestamp: '2026-01-03T19:00:00.123Z',
    messageId: 'id' + i,
    source: 'sender@example.test',
    destination: ['recipient@example.test'],
    headers: [
      { name: 'X-T', value: 'a' },
      { name: 'x-t', value: 'b' },
    ],
    commonHeaders: i % 3 ? commonHeaders : undefined,
  }
  const mime = [
    'From: from@example.test',
    'To: to@example.test, a@example.test',
    'Cc: cc@example.test',
    'Subject: example',
    'Message-Id: <test@example.test>',
    'In-Reply-To: <prev>',
    'References: <a> <b>',
    'X-Test: a',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="xyz"',
    '',
    '--xyz',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'hello π',
    '--xyz',
    'Content-Type: application/octet-stream; name="data.bin"',
    'Content-Disposition: attachment; filename="data.bin"',
    'Content-Transfer-Encoding: base64',
    '',
    'AAWB/w==',
    '--xyz--',
    '',
  ].join('\r\n')
  const content = i % 5 ? undefined : Buffer.from(mime).toString('base64')
  const type =
    i % 7 === 1
      ? 'SubscriptionConfirmation'
      : i % 7 === 2
        ? 'UnsubscribeConfirmation'
        : 'Notification'
  const payload = {
    Message: JSON.stringify({ mail, content }),
    MessageId: 'notification' + i,
    Subject: i % 3 ? 'mail' : undefined,
    Timestamp: '2026-02-01T11:00:00.000Z',
    TopicArn: arn,
    Type: type,
    SigningCertURL: url,
    SignatureVersion: i % 2 ? '2' : '1',
  }
  if (type !== 'Notification')
    Object.assign(payload, { Token: 'test', SubscribeURL: 'https://example.test/confirm' })
  const canonical = buildSnsCanonicalString(payload)
  payload.Signature = createSign(i % 2 ? 'RSA-SHA256' : 'RSA-SHA1')
    .update(canonical)
    .sign(key, 'base64')
  const topic = i % 3 ? arn : ''
  const account = i % 3 === 1 ? '' : '123456789012'
  process.env.AWS_SES_INBOUND_TOPIC_ARN = topic
  process.env.AWS_SES_INBOUND_ACCOUNT_ID = account
  const checks = []
  for (const patch of [
    {},
    { Message: 'changed' },
    { SignatureVersion: '0' },
    { SigningCertURL: 'http://sns.us-west-2.amazonaws.com/x.pem' },
    { SigningCertURL: 'https://sns.us-west-2.amazonaws.com.bad.test/x.pem' },
    { TopicArn: arn.replace('123', '999') },
    { Signature: '' },
  ])
    checks.push({
      patch,
      ok: await provider.verifySignature({}, JSON.stringify({ ...payload, ...patch })),
    })
  const email = await provider.parseWebhookPayload({}, JSON.stringify(payload))
  sent = undefined
  if (email.to.length) await provider.replyTo(email, { textBody: 'answer' })
  cases.push({ payload, topic, account, canonical, checks, email, sent })
}
console.log(JSON.stringify({ cases, calls, cert }))
