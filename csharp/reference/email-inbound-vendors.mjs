import { text as readStdin } from 'node:stream/consumers'
import crypto from 'node:crypto'
import { bond } from '@molecule/api-bond'
import { setTransport } from '@molecule/api-emails'
import * as resend from '@molecule/api-emails-resend'
import * as agentmail from '@molecule/api-emails-inbound-agentmail'
import * as sesInbound from '@molecule/api-emails-inbound-ses'

bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

const input = JSON.parse(await readStdin(process.stdin))
const { baseUrl, snsCertPem, snsKeyPem, fixedNowSec } = input

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      status: err?.status ?? err?.statusCode ?? undefined,
      code: err?.code ?? undefined,
      errorKey: err?.errorKey ?? undefined,
      retryAfterSeconds: err?.retryAfterSeconds ?? undefined,
    }
  }
}

function withEnv(vars, fn) {
  const saved = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    if (v === undefined || v === null) delete process.env[k]
    else process.env[k] = v
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  try {
    const res = fn()
    if (res && typeof res.then === 'function') {
      return res.finally(restore)
    }
    restore()
    return res
  } catch (err) {
    restore()
    throw err
  }
}

// =========================================================================
// 1. @molecule/api-emails-resend
// =========================================================================
const resendEnv = {
  RESEND_API_KEY: 're_test_key',
  RESEND_BASE_URL: `${baseUrl}/resend`,
  RESEND_FROM: 'Acme <fallback@example.com>',
}

const resendResult = {
  fullSend: await withEnv(resendEnv, () =>
    capture(() =>
      resend.sendMail({
        from: { name: 'Alice\r\nSmith', address: 'alice@example.com' },
        to: ['bob@example.com', { name: 'Doe, Jane', address: 'jane@example.com' }],
        cc: [{ name: 'Carol', address: 'carol@example.com' }],
        bcc: ['audit@example.com'],
        replyTo: { name: 'Support', address: 'support@example.com' },
        subject: 'Hello from Resend',
        text: 'Plain text body',
        html: '<p>HTML body</p>',
        attachments: [
          {
            filename: 'note.txt',
            content: Buffer.from('hello-buf', 'utf8'),
            contentType: 'text/plain',
          },
          {
            filename: 'logo.png',
            content: Buffer.from('png-bytes', 'utf8').toString('base64'),
            encoding: 'base64',
            contentType: 'image/png',
            cid: 'logo-1',
          },
        ],
      }),
    ),
  ),
  fallbackFrom: await withEnv(resendEnv, () =>
    capture(() =>
      resend.sendMail({
        from: '',
        to: 'bob@example.com',
        subject: 'Fallback sender',
        text: 'hi',
      }),
    ),
  ),
  missingFromAndFallback: await withEnv(
    { RESEND_API_KEY: 're_test_key', RESEND_BASE_URL: `${baseUrl}/resend`, RESEND_FROM: undefined },
    () =>
      capture(() =>
        resend.sendMail({
          from: '',
          to: 'bob@example.com',
          subject: 'No sender',
          text: 'hi',
        }),
      ),
  ),
  missingApiKey: await withEnv(
    { RESEND_API_KEY: undefined, RESEND_BASE_URL: `${baseUrl}/resend`, RESEND_FROM: 'a@b.com' },
    () =>
      capture(() =>
        resend.sendMail({
          from: 'a@b.com',
          to: 'bob@example.com',
          subject: 'No key',
          text: 'hi',
        }),
      ),
  ),
  headerInjection: await withEnv(resendEnv, () =>
    capture(() =>
      resend.sendMail({
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'Bad\r\nSubject',
        text: 'hi',
      }),
    ),
  ),
  streamAttachment: await withEnv(resendEnv, () =>
    capture(() =>
      resend.sendMail({
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'Stream',
        text: 'hi',
        attachments: [{ filename: 's.bin', content: {} }],
      }),
    ),
  ),
  apiError403: await withEnv({ ...resendEnv, RESEND_BASE_URL: `${baseUrl}/resend-403` }, () =>
    capture(() =>
      resend.sendMail({
        from: 'unverified@example.com',
        to: 'bob@example.com',
        subject: 'Forbidden',
        text: 'hi',
      }),
    ),
  ),
  apiError502Plain: await withEnv({ ...resendEnv, RESEND_BASE_URL: `${baseUrl}/resend-502` }, () =>
    capture(() =>
      resend.sendMail({
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'Gateway',
        text: 'hi',
      }),
    ),
  ),
  apiError500Empty: await withEnv({ ...resendEnv, RESEND_BASE_URL: `${baseUrl}/resend-500` }, () =>
    capture(() =>
      resend.sendMail({
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'Empty',
        text: 'hi',
      }),
    ),
  ),
  redirectRejected: await withEnv({ ...resendEnv, RESEND_BASE_URL: `${baseUrl}/resend-302` }, () =>
    capture(() =>
      resend.sendMail({
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'Redirect',
        text: 'hi',
      }),
    ),
  ),
  secrets: resend.emailsResendSecretDefinitions,
}

// =========================================================================
// 2. @molecule/api-emails-inbound-agentmail
// =========================================================================
const svixRawKey = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')
const svixSecret = `whsec_${svixRawKey.toString('base64')}`
const svixBody = JSON.stringify({
  event_type: 'message.received',
  message: { inbox_id: 'ibx-1', message_id: '<m1@agentmail.to>' },
})
const nowSec = Math.floor(Date.now() / 1000)

function signSvix(id, ts, rawBody, keyBuf = svixRawKey) {
  const sig = crypto.createHmac('sha256', keyBuf).update(`${id}.${ts}.${rawBody}`).digest('base64')
  return `v1,${sig}`
}

const agentmailEnv = {
  AGENTMAIL_API_KEY: 'am_test_key',
  AGENTMAIL_WEBHOOK_SECRET: svixSecret,
  AGENTMAIL_BASE_URL: `${baseUrl}/agentmail`,
  AGENTMAIL_INBOX_ID: undefined,
  AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS: undefined,
}

agentmail._resetInboxMemo()

const completeEvent = {
  type: 'event',
  event_type: 'message.received',
  event_id: 'evt-1',
  message: {
    inbox_id: 'ibx-1',
    message_id: '<msg-1@agentmail.to>',
    from: 'Alice <alice@example.com>',
    to: ['agent@agentmail.to'],
    cc: ['team@example.com'],
    subject: 'Need help',
    text: 'Hello agent',
    html: '<p>Hello agent</p>',
    headers: { 'X-Custom': 'one', 'x-custom': 'two', 'Message-ID': '<msg-1@agentmail.to>' },
    in_reply_to: '<parent-1@example.com>',
    references: ['<root-0@example.com>', '<parent-1@example.com>'],
    timestamp: '2026-04-01T12:00:00.000Z',
  },
}

const hydratedEvent = {
  event_type: 'message.received.spam',
  message: {
    inbox_id: 'ibx-2',
    message_id: '<big+1@agentmail.to>',
    from_: 'Bob <bob@example.com>',
    to: ['agent@agentmail.to'],
    subject: 'Big mail',
    created_at: '2026-04-01T13:00:00.000Z',
    attachments: [
      {
        attachment_id: 'att-1',
        filename: 'report.pdf',
        content_type: 'application/pdf',
        size: 11,
        content_id: 'cid-rep',
      },
    ],
  },
}

const parsedComplete = await withEnv(agentmailEnv, () =>
  capture(() => agentmail.parseWebhookPayload({}, JSON.stringify(completeEvent))),
)

const agentmailResult = {
  verifyMissingSecret: await withEnv({ ...agentmailEnv, AGENTMAIL_WEBHOOK_SECRET: undefined }, () =>
    capture(() => agentmail.verifySignature({}, svixBody)),
  ),
  verifyValid: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.verifySignature(
        {
          'svix-id': 'msg_1',
          'svix-timestamp': String(nowSec),
          'svix-signature': signSvix('msg_1', String(nowSec), svixBody),
        },
        svixBody,
      ),
    ),
  ),
  verifyRotatedAndAlias: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.verifySignature(
        {
          'Webhook-Id': 'msg_2',
          'Webhook-Timestamp': String(nowSec),
          'Webhook-Signature': `v2,ignored v1,AAAA ${signSvix('msg_2', String(nowSec), svixBody)}`,
        },
        Buffer.from(svixBody, 'utf8'),
      ),
    ),
  ),
  verifyTampered: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.verifySignature(
        {
          'svix-id': 'msg_1',
          'svix-timestamp': String(nowSec),
          'svix-signature': signSvix('msg_1', String(nowSec), svixBody),
        },
        svixBody + ' ',
      ),
    ),
  ),
  verifyStale: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.verifySignature(
        {
          'svix-id': 'msg_1',
          'svix-timestamp': String(nowSec - 600),
          'svix-signature': signSvix('msg_1', String(nowSec - 600), svixBody),
        },
        svixBody,
      ),
    ),
  ),
  parseComplete: parsedComplete,
  parseHydratedAndAttachment: await withEnv(agentmailEnv, () =>
    capture(() => agentmail.parseWebhookPayload({}, hydratedEvent)),
  ),
  parseInboxMismatch: await withEnv({ ...agentmailEnv, AGENTMAIL_INBOX_ID: 'ibx-other' }, () =>
    capture(() => agentmail.parseWebhookPayload({}, completeEvent)),
  ),
  parseWrongEventType: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.parseWebhookPayload(
        {},
        { event_type: 'message.sent', message: { inbox_id: 'ibx-1', message_id: '<x@y>' } },
      ),
    ),
  ),
  parseInvalidJson: await withEnv(agentmailEnv, () =>
    capture(() => agentmail.parseWebhookPayload({}, 'not-json{')),
  ),
  parseRateLimit429: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.parseWebhookPayload(
        {},
        {
          event_type: 'message.received',
          message: { inbox_id: 'ibx-429', message_id: '<rl@agentmail.to>' },
        },
      ),
    ),
  ),
  parseMissingApiKeyOnHydrate: await withEnv(
    { ...agentmailEnv, AGENTMAIL_API_KEY: undefined },
    () =>
      capture(() =>
        agentmail.parseWebhookPayload(
          {},
          {
            event_type: 'message.received',
            message: { inbox_id: 'ibx-1', message_id: '<no-body@agentmail.to>' },
          },
        ),
      ),
  ),
  supportsReply: agentmail.supportsReply(),
  replyMemoized: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.replyTo(parsedComplete.value, {
        textBody: 'Thanks!',
        htmlBody: '<p>Thanks!</p>',
        headers: { 'X-Ticket': '42' },
        attachments: [
          {
            name: 'img.png',
            contentType: 'image/png',
            contentBase64: Buffer.from('img', 'utf8').toString('base64'),
            contentId: 'cid-img',
          },
        ],
      }),
    ),
  ),
  replyUnknownInbox: await withEnv(agentmailEnv, () =>
    capture(() =>
      agentmail.replyTo(
        {
          id: '<unknown@agentmail.to>',
          from: 'alice@example.com',
          to: ['agent@agentmail.to'],
          subject: 'Hi',
          headers: {},
          receivedAt: new Date('2026-04-01T12:00:00.000Z'),
        },
        { textBody: 'Hello' },
      ),
    ),
  ),
  replyConfiguredInbox: await withEnv({ ...agentmailEnv, AGENTMAIL_INBOX_ID: 'ibx-cfg' }, () =>
    capture(() =>
      agentmail.replyTo(
        {
          id: '<unknown@agentmail.to>',
          from: 'alice@example.com',
          to: ['agent@agentmail.to'],
          subject: 'Hi',
          headers: {},
          receivedAt: new Date('2026-04-01T12:00:00.000Z'),
        },
        { textBody: 'Configured reply' },
      ),
    ),
  ),
  secrets: agentmail.agentMailInboundSecretDefinitions,
}

// =========================================================================
// 3. @molecule/api-emails-inbound-ses
// =========================================================================
const certUrl = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem'
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (String(url) === certUrl) {
    return new Response(snsCertPem, {
      status: 200,
      headers: { 'content-type': 'application/x-pem-file' },
    })
  }
  return originalFetch(url, init)
}

function signSns(payload, version = '2') {
  const withVersion = { ...payload, SignatureVersion: version, SigningCertURL: certUrl }
  const canonical = sesInbound.buildSnsCanonicalString(withVersion)
  const alg = version === '2' ? 'RSA-SHA256' : 'RSA-SHA1'
  const signer = crypto.createSign(alg)
  signer.update(canonical, 'utf8')
  signer.end()
  return { ...withVersion, Signature: signer.sign(snsKeyPem).toString('base64') }
}

const topicArn = 'arn:aws:sns:us-east-1:123456789012:ses-inbound'
const baseNotification = {
  Type: 'Notification',
  MessageId: 'sns-msg-1',
  TopicArn: topicArn,
  Subject: 'Amazon SES Email Receipt Notification',
  Message: JSON.stringify({
    notificationType: 'Received',
    mail: {
      timestamp: '2026-04-01T10:00:00.000Z',
      source: 'sender@example.com',
      messageId: 'ses-id-1',
      destination: ['inbox@app.example'],
    },
  }),
  Timestamp: '2026-04-01T10:00:01.000Z',
}

const signedV2 = signSns(baseNotification, '2')
const signedV1 = signSns(baseNotification, '1')

const mimeBoundary = 'MIXED-42'
const altBoundary = 'ALT-42'
const rawMime = [
  'From: Alice <alice@example.com>',
  'To: Support <support@helpdesk.example>',
  'Cc: mgr@example.com, ops@helpdesk.example',
  'Subject: =?UTF-8?B?SGVsbG8gU0VT?=',
  'Message-ID: <mime-1@mail.example.com>',
  'In-Reply-To: <orig-1@mail.example.com>',
  'References: <orig-0@mail.example.com> <orig-1@mail.example.com>',
  'Date: Mon, 01 Jan 2024 00:00:00 +0000',
  'MIME-Version: 1.0',
  `Content-Type: multipart/mixed; boundary="${mimeBoundary}"`,
  '',
  `--${mimeBoundary}`,
  `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
  '',
  `--${altBoundary}`,
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Hello from MIME body.',
  '',
  `--${altBoundary}`,
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hello HTML</p>',
  '',
  `--${altBoundary}--`,
  '',
  `--${mimeBoundary}`,
  'Content-Type: text/plain; name="note.txt"',
  'Content-Disposition: attachment; filename="note.txt"',
  'Content-ID: <att-cid-1>',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('hello-attach', 'utf8').toString('base64'),
  '',
  `--${mimeBoundary}--`,
  '',
].join('\r\n')

const sesMimeNotification = {
  ...signedV2,
  Message: JSON.stringify({
    notificationType: 'Received',
    mail: {
      timestamp: '2026-04-02T08:30:00.000Z',
      source: 'alice@example.com',
      messageId: 'ses-mime-id-99',
      destination: ['support@helpdesk.example'],
    },
    content: Buffer.from(rawMime, 'utf8').toString('base64'),
  }),
}

const sesHeaderOnlyNotification = {
  ...signedV2,
  Message: JSON.stringify({
    notificationType: 'Received',
    mail: {
      timestamp: '2026-04-02T09:00:00.000Z',
      source: 'bounce@example.com',
      messageId: 'ses-hdr-only-1',
      destination: ['inbox@app.example'],
      headers: [
        { name: 'X-Trace', value: 'a' },
        { name: 'x-trace', value: 'b' },
      ],
      commonHeaders: {
        from: ['Bob <bob@example.com>'],
        to: ['inbox@app.example'],
        cc: ['cc@app.example'],
        subject: 'Header only',
        messageId: '<common-id@example.com>',
        inReplyTo: '<parent-id@example.com>',
        references: '<r1@example.com> <r2@example.com>',
      },
    },
  }),
}

const subConfirmation = {
  ...signedV2,
  Type: 'SubscriptionConfirmation',
  MessageId: 'sub-1',
  SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc',
  Token: 'abc',
  Message: 'Confirm',
}

const dispatchedReplies = []
setTransport({
  async sendMail(msg) {
    dispatchedReplies.push({
      ...msg,
      attachments: msg.attachments?.map((a) => ({
        filename: a.filename,
        contentBase64: Buffer.isBuffer(a.content)
          ? a.content.toString('base64')
          : String(a.content),
        contentType: a.contentType,
        cid: a.cid,
      })),
    })
    return { accepted: [String(msg.to)], rejected: [], messageId: 'out-reply-1' }
  },
})

sesInbound._resetSigningCertCache()

const certUrlTests = [
  'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abcd.pem',
  'https://sns.us-gov-west-1.amazonaws.com/SimpleNotificationService-abcd.pem',
  'https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-abcd.pem',
  'http://sns.us-east-1.amazonaws.com/SimpleNotificationService-abcd.pem',
  'https://sns.s3-us-west-2.amazonaws.com/SimpleNotificationService-x.pem',
  'https://attacker-bucket.s3.us-east-1.amazonaws.com/x.pem',
  'https://sns.us-east-1.amazonaws.com@evil.example/x.pem',
  'https://sns.us-east-1.amazonaws.com/not-a-pem',
  'not-a-url',
]

const parsedHeaderOnly = await capture(() =>
  sesInbound.parseWebhookPayload({}, JSON.stringify(sesHeaderOnlyNotification)),
)
const parsedMime = await capture(() =>
  sesInbound.parseWebhookPayload({}, JSON.stringify(sesMimeNotification)),
)

const sesResult = {
  certUrlChecks: certUrlTests.map((u) => [u, sesInbound.isAllowedSigningCertUrl(u)]),
  canonicalNotification: sesInbound.buildSnsCanonicalString(baseNotification),
  canonicalConfirm: sesInbound.buildSnsCanonicalString(subConfirmation),
  verifyNoPin: await withEnv(
    { AWS_SES_INBOUND_TOPIC_ARN: undefined, AWS_SES_INBOUND_ACCOUNT_ID: undefined },
    () => capture(() => sesInbound.verifySignature({}, JSON.stringify(signedV2))),
  ),
  verifyValidV2ByTopic: await withEnv(
    { AWS_SES_INBOUND_TOPIC_ARN: topicArn, AWS_SES_INBOUND_ACCOUNT_ID: undefined },
    () => capture(() => sesInbound.verifySignature({}, JSON.stringify(signedV2))),
  ),
  verifyValidV1ByAccount: await withEnv(
    { AWS_SES_INBOUND_TOPIC_ARN: undefined, AWS_SES_INBOUND_ACCOUNT_ID: '123456789012' },
    () => capture(() => sesInbound.verifySignature({}, JSON.stringify(signedV1))),
  ),
  verifyWrongTopic: await withEnv(
    {
      AWS_SES_INBOUND_TOPIC_ARN: 'arn:aws:sns:us-east-1:999999999999:other',
      AWS_SES_INBOUND_ACCOUNT_ID: undefined,
    },
    () => capture(() => sesInbound.verifySignature({}, JSON.stringify(signedV2))),
  ),
  verifyTampered: await withEnv(
    { AWS_SES_INBOUND_TOPIC_ARN: topicArn, AWS_SES_INBOUND_ACCOUNT_ID: undefined },
    () =>
      capture(() =>
        sesInbound.verifySignature({}, JSON.stringify({ ...signedV2, Message: 'tampered' })),
      ),
  ),
  verifyBadCertUrl: await withEnv(
    { AWS_SES_INBOUND_TOPIC_ARN: topicArn, AWS_SES_INBOUND_ACCOUNT_ID: undefined },
    () =>
      capture(() =>
        sesInbound.verifySignature(
          {},
          JSON.stringify({
            ...signedV2,
            SigningCertURL: 'https://attacker.s3.us-east-1.amazonaws.com/x.pem',
          }),
        ),
      ),
  ),
  parseSubscriptionConfirm: await capture(() =>
    sesInbound.parseWebhookPayload({}, JSON.stringify(subConfirmation)),
  ),
  parseHeaderOnly: parsedHeaderOnly,
  parseMime: parsedMime,
  parseInvalidJson: await capture(() => sesInbound.parseWebhookPayload({}, 'bad{')),
  parseNotSns: await capture(() =>
    sesInbound.parseWebhookPayload({}, JSON.stringify({ hello: 'world' })),
  ),
  supportsReply: sesInbound.supportsReply(),
  replySuccess: await capture(() =>
    sesInbound.replyTo(parsedHeaderOnly.value, {
      textBody: 'Got it',
      htmlBody: '<p>Got it</p>',
      headers: { 'X-Reply': 'yes' },
      attachments: [
        {
          name: 'doc.txt',
          contentType: 'text/plain',
          contentBase64: Buffer.from('reply-file', 'utf8').toString('base64'),
          contentId: 'cid-doc',
        },
      ],
    }),
  ),
  dispatchedReplies,
  replyNoFrom: await capture(() =>
    sesInbound.replyTo(
      { id: 'x', from: 'a@b.com', to: [], subject: 'Hi', headers: {}, receivedAt: new Date() },
      { textBody: 'fail' },
    ),
  ),
  secrets: sesInbound.emailsInboundSesSecretDefinitions,
}

globalThis.fetch = originalFetch
console.log(
  JSON.stringify({
    resend: resendResult,
    agentmail: agentmailResult,
    ses: sesResult,
    nowSec,
    fixedNowSec,
  }),
)
