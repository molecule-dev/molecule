import { createHmac, createSign, generateKeyPairSync } from 'node:crypto'
import { setTransport } from '@molecule/api-emails'
import * as agentmail from '@molecule/api-emails-inbound-agentmail'
import * as mailgun from '@molecule/api-emails-inbound-mailgun'
import * as ses from '@molecule/api-emails-inbound-ses'

const now = Math.floor(Date.now() / 1000)
const ENV_KEYS = [
  'AGENTMAIL_API_KEY',
  'AGENTMAIL_WEBHOOK_SECRET',
  'AGENTMAIL_INBOX_ID',
  'AGENTMAIL_BASE_URL',
  'AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS',
  'MAILGUN_API_KEY',
  'MAILGUN_WEBHOOK_SIGNING_KEY',
  'MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS',
  'AWS_SES_INBOUND_TOPIC_ARN',
  'AWS_SES_INBOUND_ACCOUNT_ID',
]

function withEnv(env, fn) {
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v !== undefined && v !== null) process.env[k] = v
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  try {
    const res = fn()
    if (res && typeof res.then === 'function') return res.finally(restore)
    restore()
    return res
  } catch (e) {
    restore()
    throw e
  }
}

function captureError(e) {
  const err = { message: e.message }
  if (e.statusCode !== undefined) err.statusCode = e.statusCode
  if (e.errorKey !== undefined) err.errorKey = e.errorKey
  if (e.code !== undefined) err.code = e.code
  if (e.errorName !== undefined) err.errorName = e.errorName
  if (e.fix !== undefined) err.fix = e.fix
  if (e.retryAfterSeconds !== undefined) err.retryAfterSeconds = e.retryAfterSeconds
  return { error: err }
}

function derLen(n) {
  if (n < 128) return Buffer.from([n])
  const bytes = []
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag, ...parts) {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}

function makeSelfSignedCert() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const alg = Buffer.from('300d06092a864886f70d01010b0500', 'hex')
  const cn = tlv(
    0x30,
    tlv(0x31, tlv(0x30, Buffer.from('0603550403', 'hex'), tlv(0x0c, Buffer.from('test-sns')))),
  )
  const validity = tlv(
    0x30,
    tlv(0x17, Buffer.from('240101000000Z')),
    tlv(0x17, Buffer.from('350101000000Z')),
  )
  const tbs = tlv(
    0x30,
    tlv(0xa0, Buffer.from('020102', 'hex')),
    Buffer.from('020101', 'hex'),
    alg,
    cn,
    validity,
    cn,
    spki,
  )
  const sig = createSign('RSA-SHA256').update(tbs).sign(privateKey)
  const der = tlv(0x30, tbs, alg, tlv(0x03, Buffer.from([0]), sig))
  const pem = `-----BEGIN CERTIFICATE-----\n${der
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n')}\n-----END CERTIFICATE-----\n`
  return { pem, privateKey }
}

const out = {}

// 1. AgentMail
{
  const secretBytes = Buffer.from('agentmail-test-secret-0123456789')
  const testSecret = `whsec_${secretBytes.toString('base64')}`
  const testApiKey = ['am', 'test', 'key', '123456'].join('_')
  const inboxId = 'inbox_abc'
  const messageId = '<orig-1@mail.example.com>'
  const baseEnv = { AGENTMAIL_API_KEY: testApiKey, AGENTMAIL_WEBHOOK_SECRET: testSecret }

  const signSvix = (body, { id = 'msg_1', ts = now, key = secretBytes, prefix = 'svix' } = {}) => {
    const sig = createHmac('sha256', key)
      .update(Buffer.concat([Buffer.from(`${id}.${ts}.`, 'utf8'), Buffer.from(body, 'utf8')]))
      .digest('base64')
    return {
      [`${prefix}-id`]: id,
      [`${prefix}-timestamp`]: String(ts),
      [`${prefix}-signature`]: `v1,${sig}`,
    }
  }

  const minEvent = {
    event_type: 'message.received',
    event_id: 'evt_min',
    message: {
      inbox_id: inboxId,
      message_id: messageId,
      from: 'alice@example.com',
      to: ['support@agent.agentmail.to'],
      text: 'hi',
      timestamp: '2026-09-01T10:00:00Z',
    },
  }
  const minBody = JSON.stringify(minEvent)
  const validHdr = signSvix(minBody)

  const verifySpecs = [
    { env: baseEnv, headers: validHdr, body: minBody },
    {
      env: baseEnv,
      headers: {
        'Svix-Id': validHdr['svix-id'],
        'SVIX-TIMESTAMP': validHdr['svix-timestamp'],
        'Svix-Signature': `v1,${'A'.repeat(43)}= ${validHdr['svix-signature']}`,
      },
      body: minBody,
      binary: true,
    },
    { env: baseEnv, headers: signSvix(minBody, { prefix: 'webhook' }), body: minBody },
    {
      env: baseEnv,
      headers: { ...validHdr, 'svix-signature': `v1,${'A'.repeat(43)}=` },
      body: minBody,
    },
    { env: baseEnv, headers: validHdr, body: minBody.replace('"hi"', '"tampered"') },
    { env: baseEnv, headers: signSvix(minBody, { ts: now - 10_000 }), body: minBody },
    {
      env: { ...baseEnv, AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS: '1' },
      headers: signSvix(minBody, { ts: now - 10 }),
      body: minBody,
    },
    { env: baseEnv, headers: { ...validHdr, 'svix-timestamp': '1700000000abc' }, body: minBody },
    { env: baseEnv, headers: {}, body: minBody },
    {
      env: baseEnv,
      headers: { ...validHdr, 'svix-signature': validHdr['svix-signature'].replace('v1,', 'v2,') },
      body: minBody,
    },
    { env: { AGENTMAIL_API_KEY: testApiKey }, headers: validHdr, body: minBody },
  ]
  const verify = []
  for (const spec of verifySpecs) {
    const outcome = await withEnv(spec.env, async () => {
      try {
        const b = spec.binary ? Buffer.from(spec.body, 'utf8') : spec.body
        return { value: await agentmail.verifySignature(spec.headers, b) }
      } catch (e) {
        return captureError(e)
      }
    })
    verify.push({ ...spec, outcome })
  }

  const fullEvent = {
    type: 'event',
    event_type: 'message.received',
    message: {
      inbox_id: inboxId,
      message_id: messageId,
      timestamp: '2026-09-01T10:00:00Z',
      from: 'Alice <alice@example.com>',
      to: ['support@agent.agentmail.to', 'ops@agent.agentmail.to'],
      cc: ['"Manager, M." <mgr@example.com>'],
      subject: 'Help me',
      text: 'Printer on fire.',
      html: '<p>Printer on fire.</p>',
      attachments: [
        {
          attachment_id: 'att_1',
          size: 5,
          filename: 'photo.png',
          content_type: 'image/png',
          content_disposition: 'inline',
          content_id: '<inline-1>',
        },
        { attachment_id: 'att_2', size: 3, filename: 'inv.pdf', content_type: 'application/pdf' },
        { size: 1 },
      ],
      in_reply_to: '<prev-1@mail.example.com>',
      references: ['<prev-1@mail.example.com>', '<prev-0@mail.example.com>'],
      headers: { From: 'Alice <alice@example.com>', 'X-Custom': 'one' },
    },
  }
  const hydrateEvent = {
    event_type: 'message.received',
    message: {
      inbox_id: inboxId,
      message_id: messageId,
      from_: 'Bob <bob@example.com>',
      to: ['support@agent.agentmail.to'],
      timestamp: 'garbage',
      created_at: '2026-09-02T00:00:00Z',
    },
  }
  const parseSpecs = [
    {
      env: baseEnv,
      body: JSON.stringify(fullEvent),
      fixedTime: true,
      replies: [
        {
          status: 200,
          raw: JSON.stringify({
            attachment_id: 'att_1',
            size: 5,
            download_url: 'https://files.example/a1',
          }),
        },
        { status: 200, raw: 'hello' },
        {
          status: 200,
          raw: JSON.stringify({
            attachment_id: 'att_2',
            size: 3,
            download_url: 'https://files.example/a2',
          }),
        },
        { status: 200, raw: 'PDF' },
      ],
    },
    { env: baseEnv, body: minEvent, fixedTime: true, replies: [] },
    {
      env: { ...baseEnv, AGENTMAIL_BASE_URL: 'https://api.agentmail.eu/' },
      body: hydrateEvent,
      fixedTime: true,
      replies: [
        {
          status: 200,
          raw: JSON.stringify({
            inbox_id: 'ignored',
            message_id: 'ignored',
            subject: 'Big',
            text: 'hydrated body',
            html: '<p>big</p>',
            headers: { 'X-Big': 'yes' },
          }),
        },
      ],
    },
    { env: { AGENTMAIL_WEBHOOK_SECRET: testSecret }, body: hydrateEvent, replies: [] },
    {
      env: baseEnv,
      body: JSON.stringify(fullEvent),
      replies: [
        {
          status: 429,
          headers: { 'retry-after': '12' },
          raw: JSON.stringify({
            name: 'RateLimitError',
            code: 'rate_limit_exceeded',
            message: 'Slow down.',
          }),
        },
      ],
    },
    { env: { ...baseEnv, AGENTMAIL_INBOX_ID: 'inbox_other' }, body: minEvent, replies: [] },
    {
      env: { ...baseEnv, AGENTMAIL_INBOX_ID: inboxId },
      body: { ...minEvent, event_type: 'message.received.spam' },
      fixedTime: true,
      replies: [],
    },
    { env: baseEnv, body: 'not-json', replies: [] },
    { env: baseEnv, body: '[]', replies: [] },
    { env: baseEnv, body: { message: {} }, replies: [] },
    { env: baseEnv, body: { ...minEvent, event_type: 'message.sent' }, replies: [] },
    {
      env: baseEnv,
      body: { event_type: 'message.received', message: { inbox_id: inboxId } },
      replies: [],
    },
  ]
  const parse = []
  for (const spec of parseSpecs) {
    const calls = []
    let idx = 0
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, method: opts.method, headers: opts.headers })
      const r = spec.replies[idx++] ?? { status: 200, raw: '{}' }
      return new Response(r.raw, { status: r.status, headers: r.headers })
    }
    agentmail._resetInboxMemo()
    const outcome = await withEnv(spec.env, async () => {
      try {
        return { value: await agentmail.parseWebhookPayload({}, spec.body) }
      } catch (e) {
        return captureError(e)
      }
    })
    parse.push({ ...spec, calls, outcome })
  }

  const replySpecs = [
    {
      env: baseEnv,
      preload: true,
      reply: {
        subject: 'Ignored',
        from: 'ignored@example.com',
        textBody: 'Thanks!',
        htmlBody: '<p>Thanks!</p>',
        headers: { 'X-Ticket': 'T-1' },
        attachments: [
          {
            name: 'n.txt',
            contentType: 'text/plain',
            contentBase64: Buffer.from('hi').toString('base64'),
            contentId: 'c1',
          },
          {
            name: 'p.txt',
            contentType: 'text/plain',
            contentBase64: Buffer.from('ok').toString('base64'),
          },
        ],
      },
      response: { status: 200, raw: JSON.stringify({ message_id: '<r-1@agentmail.to>' }) },
    },
    {
      env: { ...baseEnv, AGENTMAIL_INBOX_ID: 'inbox_cfg' },
      preload: false,
      reply: { textBody: 'later' },
      response: { status: 200, raw: JSON.stringify({ message_id: '<r-2@agentmail.to>' }) },
    },
    {
      env: baseEnv,
      preload: false,
      reply: { textBody: 'fail' },
      response: { status: 200, raw: '{}' },
    },
    {
      env: baseEnv,
      preload: true,
      reply: { textBody: 'x' },
      response: {
        status: 401,
        raw: JSON.stringify({
          name: 'UnauthorizedError',
          code: 'unknown_api_key',
          message: 'Bad key.',
          fix: 'Regen.',
        }),
      },
    },
    {
      env: baseEnv,
      preload: true,
      reply: { textBody: 'x' },
      response: { status: 413, raw: 'Request entity too large' },
    },
    {
      env: { AGENTMAIL_WEBHOOK_SECRET: testSecret },
      preload: true,
      reply: { textBody: 'x' },
      response: { status: 200, raw: '{}' },
    },
  ]
  const reply = []
  for (const spec of replySpecs) {
    const calls = []
    agentmail._resetInboxMemo()
    const baseEmail = await withEnv(baseEnv, () => agentmail.parseWebhookPayload({}, minEvent))
    if (!spec.preload) agentmail._resetInboxMemo()
    globalThis.fetch = async (url, opts) => {
      calls.push({
        url,
        method: opts.method,
        headers: opts.headers,
        body: opts.body ? JSON.parse(opts.body) : null,
      })
      return new Response(spec.response.raw, {
        status: spec.response.status,
        headers: spec.response.headers,
      })
    }
    const outcome = await withEnv(spec.env, async () => {
      try {
        return { value: await agentmail.replyTo(baseEmail, spec.reply) }
      } catch (e) {
        return captureError(e)
      }
    })
    reply.push({ ...spec, email: baseEmail, calls, outcome })
  }
  out.agentmail = { supportsReply: agentmail.supportsReply(), verify, parse, reply }
}

// 2. Mailgun
{
  const apiKey = 'key-mg-test-123'
  const webhookKey = 'whsec-mg-456'
  const signForm = (fields, key = apiKey, ts = now, token = 'tok-1', upper = false) => {
    let sig = createHmac('sha256', key).update(`${ts}${token}`).digest('hex')
    if (upper) sig = sig.toUpperCase()
    return new URLSearchParams({
      timestamp: String(ts),
      token,
      signature: sig,
      ...fields,
    }).toString()
  }
  const verifySpecs = [
    { env: { MAILGUN_API_KEY: apiKey }, body: signForm({ From: 'a@x' }) },
    {
      env: { MAILGUN_API_KEY: apiKey },
      body: signForm({ From: 'a@x' }, apiKey, now, 'tok-u', true),
      binary: true,
    },
    {
      env: { MAILGUN_API_KEY: apiKey, MAILGUN_WEBHOOK_SIGNING_KEY: webhookKey },
      body: signForm({ Subject: 'ok' }, webhookKey),
    },
    {
      env: { MAILGUN_API_KEY: apiKey, MAILGUN_WEBHOOK_SIGNING_KEY: webhookKey },
      body: signForm({ Subject: 'bad' }, apiKey),
    },
    {
      env: { MAILGUN_WEBHOOK_SIGNING_KEY: webhookKey },
      body: signForm({ Subject: 'only' }, webhookKey),
    },
    {
      env: { MAILGUN_API_KEY: apiKey },
      body: new URLSearchParams({
        timestamp: String(now),
        token: 't',
        signature: 'a'.repeat(64),
      }).toString(),
    },
    { env: { MAILGUN_API_KEY: apiKey }, body: signForm({ Subject: 'old' }, apiKey, now - 10_000) },
    {
      env: { MAILGUN_API_KEY: apiKey, MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS: '1' },
      body: signForm({ Subject: 'old' }, apiKey, now - 10),
    },
    {
      env: { MAILGUN_API_KEY: apiKey },
      body: new URLSearchParams({
        timestamp: 'nan',
        token: 't',
        signature: 'a'.repeat(64),
      }).toString(),
    },
    { env: { MAILGUN_API_KEY: apiKey }, body: 'Subject=hi' },
    { env: {}, body: signForm({ Subject: 'hi' }) },
  ]
  const verify = []
  for (const spec of verifySpecs) {
    const outcome = await withEnv(spec.env, async () => {
      try {
        const b = spec.binary ? Buffer.from(spec.body, 'utf8') : spec.body
        return { value: await mailgun.verifySignature({}, b) }
      } catch (e) {
        return captureError(e)
      }
    })
    verify.push({ ...spec, outcome })
  }

  const fullForm = new URLSearchParams({
    timestamp: '1700000000',
    token: 'tok',
    signature: 'sig',
    From: 'Alice <alice@example.com>',
    To: 'support@helpdesk.example, ops@helpdesk.example',
    Cc: '"Manager, M." <mgr@example.com>',
    Subject: 'Help me',
    'body-plain': 'My printer is on fire.',
    'body-html': '<p>My printer is on fire.</p>',
    'Message-Id': '<abc-123@mail.example.com>',
    'In-Reply-To': '<prev-1@mail.example.com>',
    References: '<prev-1@mail.example.com> <prev-0@mail.example.com>',
    'message-headers': JSON.stringify([
      ['From', 'Alice <alice@example.com>'],
      ['X-Custom', 'one'],
      ['X-Custom', 'two'],
    ]),
    'attachment-count': '3',
    'attachment-1': JSON.stringify({
      name: 'photo.png',
      'content-type': 'image/png',
      size: 5,
      content: Buffer.from('hello').toString('base64'),
      'content-id': '<inline-1>',
    }),
    'attachment-2': 'not-json',
    'attachment-3': JSON.stringify({
      name: 'inv.pdf',
      'content-type': 'application/pdf',
      content: Buffer.from('PDF').toString('base64'),
    }),
  }).toString()

  const fallbackFields = {
    timestamp: '1700000000',
    From: 'alice@example.com',
    Subject: 'no id',
    'message-headers': JSON.stringify([['Date', 'Mon, 01 Jan 2024 00:00:00 +0000']]),
  }
  const parseSpecs = [
    { body: fullForm, fixedTime: true },
    {
      body: new URLSearchParams({ token: 'tok-1', ...fallbackFields }).toString(),
      fixedTime: true,
    },
    {
      body: new URLSearchParams({ token: 'tok-2', ...fallbackFields }).toString(),
      fixedTime: true,
    },
    {
      body: { From: 'a@x', To: 'b@y', Subject: 'pre', 'body-plain': 'hi', timestamp: '1700000000' },
      fixedTime: true,
    },
  ]
  const parse = []
  for (const spec of parseSpecs) {
    parse.push({ ...spec, outcome: { value: await mailgun.parseWebhookPayload({}, spec.body) } })
  }

  const replySpecs = [
    {
      email: {
        id: 'orig-1',
        from: 'alice@example.com',
        to: ['support@helpdesk.example'],
        subject: 'Help',
        headers: {},
        receivedAt: '2024-01-01T00:00:00.000Z',
        messageId: 'orig-1',
        references: ['prev-0'],
      },
      reply: {
        textBody: 'Got it',
        htmlBody: '<p>Got it</p>',
        headers: { 'X-Extra': '1' },
        attachments: [
          {
            name: 'n.txt',
            contentType: 'text/plain',
            contentBase64: Buffer.from('hello').toString('base64'),
            contentId: 'c1',
          },
        ],
      },
    },
    {
      email: {
        id: 'o2',
        from: 'a@x',
        to: ['b@y'],
        subject: 'S',
        headers: {},
        receivedAt: '2024-01-01T00:00:00.000Z',
      },
      reply: { from: 'override@desk.example', subject: 'Custom', textBody: 'hi' },
    },
    {
      email: {
        id: 'o3',
        from: 'a@x',
        to: [],
        subject: 'S',
        headers: {},
        receivedAt: '2024-01-01T00:00:00.000Z',
      },
      reply: { textBody: 'hi' },
    },
  ]
  const reply = []
  for (const spec of replySpecs) {
    const sent = []
    setTransport({
      async sendMail(msg) {
        const normalized = {
          ...msg,
          ...(msg.attachments
            ? {
                attachments: msg.attachments.map((a) => ({
                  ...a,
                  content: Buffer.from(a.content).toString('base64'),
                })),
              }
            : {}),
        }
        sent.push(normalized)
        return { accepted: [msg.to], rejected: [], messageId: 'reply-mg-1' }
      },
    })
    let outcome
    try {
      outcome = {
        value: await mailgun.replyTo(
          { ...spec.email, receivedAt: new Date(spec.email.receivedAt) },
          spec.reply,
        ),
      }
    } catch (e) {
      outcome = captureError(e)
    }
    reply.push({ ...spec, sent, outcome })
  }
  out.mailgun = { supportsReply: mailgun.supportsReply(), verify, parse, reply }
}

// 3. SES
{
  const { pem: certPem, privateKey } = makeSelfSignedCert()
  const certUrl = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem'
  const topicArn = 'arn:aws:sns:us-east-1:123456789012:ses-inbound'
  const accountId = '123456789012'

  const buildSns = (ovr = {}) => {
    const version = ovr.SignatureVersion ?? '1'
    const payload = {
      Type: ovr.Type ?? 'Notification',
      MessageId: ovr.MessageId ?? 'mid-1',
      TopicArn: ovr.TopicArn ?? topicArn,
      Message: ovr.Message ?? 'msg-body',
      Timestamp: ovr.Timestamp ?? '2024-01-01T00:00:00Z',
      SignatureVersion: version,
      SigningCertURL: ovr.SigningCertURL ?? certUrl,
      ...(ovr.Subject !== undefined ? { Subject: ovr.Subject } : {}),
      ...(ovr.Token !== undefined ? { Token: ovr.Token } : {}),
      ...(ovr.SubscribeURL !== undefined ? { SubscribeURL: ovr.SubscribeURL } : {}),
    }
    const canonical = ses.buildSnsCanonicalString(payload)
    const alg = version === '2' ? 'RSA-SHA256' : 'RSA-SHA1'
    payload.Signature =
      ovr.Signature ?? createSign(alg).update(canonical, 'utf8').sign(privateKey).toString('base64')
    return JSON.stringify(payload)
  }

  const certUrlCases = [
    'https://sns.us-west-2.amazonaws.com/SimpleNotificationService-abc.pem',
    'https://sns.us-gov-west-1.amazonaws.com/SimpleNotificationService-abc.pem',
    'https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-abc.pem',
    'http://sns.us-east-1.amazonaws.com/cert.pem',
    'https://attacker-bucket.s3.us-east-1.amazonaws.com/x.pem',
    'https://sns.s3-us-west-2.amazonaws.com/x.pem',
    'https://abc123.execute-api.us-east-1.amazonaws.com/prod/x.pem',
    'https://sns.us-east-1.amazonaws.com@evil.example/x.pem',
    'https://sns.us-east-1.amazonaws.com/no-pem',
    'not-a-url',
  ].map((url) => ({ url, expected: ses.isAllowedSigningCertUrl(url) }))

  const verifySpecs = [
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns({ Subject: 'hello' }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_ACCOUNT_ID: accountId },
      body: buildSns({ SignatureVersion: '2', Subject: 'v2' }),
      binary: true,
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns({
        Type: 'SubscriptionConfirmation',
        Token: 'tok-1',
        SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription',
      }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns({ Signature: Buffer.from('bogus').toString('base64') }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: 'not-json',
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: JSON.stringify({ Type: 'Notification' }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns({ SignatureVersion: '99', Signature: 'AAAA' }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns({ TopicArn: 'arn:aws:sns:eu-west-1:999999999999:foreign' }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_ACCOUNT_ID: accountId },
      body: buildSns({ TopicArn: 'arn:aws:sns:us-east-1:123:short' }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns({
        SigningCertURL: 'https://attacker-bucket.s3.us-east-1.amazonaws.com/evil.pem',
      }),
      certStatus: 200,
      certBody: certPem,
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns(),
      certStatus: 500,
      certBody: '',
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: topicArn },
      body: buildSns(),
      certStatus: 200,
      certBody: 'not-a-cert',
    },
    {
      env: { AWS_SES_INBOUND_TOPIC_ARN: '  ', AWS_SES_INBOUND_ACCOUNT_ID: '' },
      body: buildSns(),
      certStatus: 200,
      certBody: certPem,
    },
  ]
  const verify = []
  for (const spec of verifySpecs) {
    ses._resetSigningCertCache()
    const fetches = []
    globalThis.fetch = async (url) => {
      fetches.push(String(url))
      return new Response(spec.certBody, { status: spec.certStatus })
    }
    const outcome = await withEnv(spec.env, async () => {
      try {
        const b = spec.binary ? Buffer.from(spec.body, 'utf8') : spec.body
        return { value: await ses.verifySignature({}, b) }
      } catch (e) {
        return captureError(e)
      }
    })
    verify.push({ ...spec, fetches, outcome })
  }

  const rawPlain = [
    'From: Alice <alice@example.com>',
    'To: support@helpdesk.example',
    'Cc: mgr@example.com, ops@helpdesk.example',
    'Subject: Help me',
    'Message-ID: <abc-123@mail.example.com>',
    'In-Reply-To: <orig-1@mail.example.com>',
    'References: <orig-1@mail.example.com> <orig-0@mail.example.com>',
    'Date: Mon, 01 Jan 2024 00:00:00 +0000',
    'X-Custom: one',
    'X-Custom: two',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'My printer is on fire.',
    '',
  ].join('\r\n')

  const rawMulti = [
    'From: alice@example.com',
    'To: support@helpdesk.example',
    'Subject: alt test',
    'Message-ID: <m-2@x>',
    'Date: Mon, 01 Jan 2024 00:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="MIX"',
    '',
    '--MIX',
    'Content-Type: multipart/alternative; boundary="ALT"',
    '',
    '--ALT',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'plain body',
    '--ALT',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>html body</p>',
    '--ALT--',
    '--MIX',
    'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    'Content-ID: <cid-99>',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('hello-attach', 'utf8').toString('base64'),
    '--MIX--',
    '',
  ].join('\r\n')

  const snsWrap = (sesMsg, extra = {}) => ({
    Type: 'Notification',
    MessageId: 'sns-1',
    TopicArn: topicArn,
    Message: typeof sesMsg === 'string' ? sesMsg : JSON.stringify(sesMsg),
    Timestamp: '2024-01-01T00:00:00Z',
    SignatureVersion: '1',
    Signature: 'x',
    SigningCertURL: certUrl,
    ...extra,
  })
  const parseSpecs = [
    {
      body: JSON.stringify(
        snsWrap({
          notificationType: 'Received',
          mail: {
            timestamp: '2024-01-01T00:00:00Z',
            source: 'alice@example.com',
            messageId: 'ses-1',
            destination: ['support@helpdesk.example'],
          },
          content: Buffer.from(rawPlain, 'utf8').toString('base64'),
        }),
      ),
      fixedTime: true,
    },
    {
      body: snsWrap({
        notificationType: 'Received',
        mail: {
          timestamp: '2024-01-01T00:00:00Z',
          source: 'alice@example.com',
          messageId: 'ses-2',
          destination: ['support@helpdesk.example'],
        },
        content: Buffer.from(rawMulti, 'utf8').toString('base64'),
      }),
      fixedTime: true,
    },
    {
      body: JSON.stringify(
        snsWrap({
          notificationType: 'Received',
          mail: {
            timestamp: '2024-02-02T03:04:05Z',
            source: 'alice@example.com',
            messageId: 'ses-only',
            destination: ['support@helpdesk.example'],
            commonHeaders: {
              from: ['Alice <alice@example.com>'],
              to: ['support@helpdesk.example'],
              cc: ['mgr@example.com'],
              subject: 'Header-only',
              messageId: '<m-1@x>',
              inReplyTo: '<orig-1@x>',
              references: '<orig-1@x> <orig-0@x>',
            },
            headers: [
              { name: 'X-SES-Spam-Verdict', value: 'PASS' },
              { name: 'X-Custom', value: 'one' },
              { name: 'X-Custom', value: 'two' },
            ],
          },
        }),
      ),
      fixedTime: true,
    },
    {
      body: JSON.stringify(
        snsWrap('You have chosen to subscribe...', {
          Type: 'SubscriptionConfirmation',
          MessageId: 'sns-sc',
          Token: 'tok',
          SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription',
        }),
      ),
      fixedTime: true,
    },
    { body: 'not-json' },
    { body: JSON.stringify({ foo: 'bar' }) },
    { body: JSON.stringify(snsWrap('not-json')) },
    { body: JSON.stringify(snsWrap({ notificationType: 'Received' })) },
  ]
  const parse = []
  for (const spec of parseSpecs) {
    let outcome
    try {
      outcome = { value: await ses.parseWebhookPayload({}, spec.body) }
    } catch (e) {
      outcome = captureError(e)
    }
    parse.push({ ...spec, outcome })
  }

  const replySpecs = [
    {
      email: {
        id: 'orig-1',
        from: 'alice@example.com',
        to: ['support@helpdesk.example'],
        subject: 'Help',
        headers: {},
        receivedAt: '2024-01-01T00:00:00.000Z',
        messageId: 'orig-1',
        references: ['prev-0'],
      },
      reply: {
        textBody: 'On it',
        htmlBody: '<p>On it</p>',
        attachments: [
          {
            name: 'a.txt',
            contentType: 'text/plain',
            contentBase64: Buffer.from('abc').toString('base64'),
            contentId: 'c1',
          },
        ],
      },
    },
    {
      email: {
        id: 'o2',
        from: 'a@x',
        to: [],
        subject: 'S',
        headers: {},
        receivedAt: '2024-01-01T00:00:00.000Z',
      },
      reply: { textBody: 'hi' },
    },
  ]
  const reply = []
  for (const spec of replySpecs) {
    const sent = []
    setTransport({
      async sendMail(msg) {
        const normalized = {
          ...msg,
          ...(msg.attachments
            ? {
                attachments: msg.attachments.map((a) => ({
                  ...a,
                  content: Buffer.from(a.content).toString('base64'),
                })),
              }
            : {}),
        }
        sent.push(normalized)
        return { accepted: [msg.to], rejected: [], messageId: 'reply-ses-1' }
      },
    })
    let outcome
    try {
      outcome = {
        value: await ses.replyTo(
          { ...spec.email, receivedAt: new Date(spec.email.receivedAt) },
          spec.reply,
        ),
      }
    } catch (e) {
      outcome = captureError(e)
    }
    reply.push({ ...spec, sent, outcome })
  }
  out.ses = { supportsReply: ses.supportsReply(), certUrlCases, verify, parse, reply }
}

console.log(JSON.stringify(out))
