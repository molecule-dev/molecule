import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHmac, createSign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bond, reset as resetBonds } from '@molecule/api-bond'
import {
  parseWebhookPayload,
  replyTo,
  setProvider,
  supportsReply,
  verifySignature,
} from '@molecule/api-emails-inbound'
import * as agentmail from '@molecule/api-emails-inbound-agentmail'
import * as mailgun from '@molecule/api-emails-inbound-mailgun'
import * as ses from '@molecule/api-emails-inbound-ses'

const FIXED_NOW_SEC = 1_731_705_121
const FIXED_NOW_MS = FIXED_NOW_SEC * 1000
const realDateNow = Date.now
Date.now = () => FIXED_NOW_MS

const normalizeEmail = (email) => ({
  ...email,
  receivedAt: email.receivedAt instanceof Date ? email.receivedAt.toISOString() : email.receivedAt,
})

const captureError = async (fn) => {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return {
      ok: false,
      name: error?.name ?? 'Error',
      message: error?.message ?? String(error),
      statusCode: error?.statusCode ?? null,
      errorKey: error?.errorKey ?? null,
      code: error?.code ?? null,
      errorName: error?.errorName ?? null,
      fix: error?.fix ?? null,
      retryAfterSeconds: error?.retryAfterSeconds ?? null,
    }
  }
}

const jsonResponse = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  })

// ============================================================================
// 1. AgentMail Inbound (@molecule/api-emails-inbound-agentmail)
// ============================================================================
const runAgentMail = async () => {
  resetBonds()
  setProvider(agentmail.provider)
  agentmail._resetInboxMemo()

  const SECRET_BYTES = Buffer.from('agentmail-test-secret-0123456789')
  const TEST_SECRET = `whsec_${SECRET_BYTES.toString('base64')}`
  const TEST_API_KEY = 'am_test_key_0000'
  const INBOX_ID = 'inbox_abc123'
  const MESSAGE_ID = '<orig-1@mail.example.com>'
  const ENCODED_MESSAGE_ID = encodeURIComponent(MESSAGE_ID)
  const MESSAGE_PATH = `/v0/inboxes/${INBOX_ID}/messages/${ENCODED_MESSAGE_ID}`

  process.env.AGENTMAIL_API_KEY = TEST_API_KEY
  process.env.AGENTMAIL_WEBHOOK_SECRET = TEST_SECRET
  delete process.env.AGENTMAIL_INBOX_ID
  delete process.env.AGENTMAIL_BASE_URL
  delete process.env.AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS

  const signHeaders = (body, opts = {}) => {
    const id = opts.id ?? 'msg_2abcXYZ'
    const timestamp = opts.timestamp ?? FIXED_NOW_SEC
    const keyBytes = opts.keyBytes ?? SECRET_BYTES
    const prefix = opts.prefix ?? 'svix'
    const signature = createHmac('sha256', keyBytes)
      .update(
        Buffer.concat([
          Buffer.from(`${id}.${String(timestamp)}.`, 'utf8'),
          Buffer.from(body, 'utf8'),
        ]),
      )
      .digest('base64')
    return {
      [`${prefix}-id`]: id,
      [`${prefix}-timestamp`]: String(timestamp),
      [`${prefix}-signature`]: `v1,${signature}`,
    }
  }

  const minimalEvent = () => ({
    event_type: 'message.received',
    event_id: 'evt_min',
    message: {
      inbox_id: INBOX_ID,
      message_id: MESSAGE_ID,
      timestamp: '2026-09-01T10:00:00Z',
      from: 'alice@example.com',
      to: ['support@agent.agentmail.to'],
      text: 'hi',
    },
  })

  const fullEvent = () => ({
    type: 'event',
    event_type: 'message.received',
    event_id: 'evt_123abc',
    message: {
      inbox_id: INBOX_ID,
      thread_id: 'thd_ghi789',
      message_id: MESSAGE_ID,
      labels: ['received'],
      timestamp: '2026-09-01T10:00:00Z',
      from: 'Alice <alice@example.com>',
      to: ['support@agent.agentmail.to', 'ops@agent.agentmail.to'],
      cc: ['"Manager, M." <mgr@example.com>'],
      subject: 'Help me please',
      preview: 'My printer is on fire.',
      text: 'My printer is on fire.',
      html: '<p>My printer is on fire.</p>',
      attachments: [
        {
          attachment_id: 'att_1',
          size: 5,
          filename: 'photo.png',
          content_type: 'image/png',
          content_disposition: 'inline',
          content_id: '<inline-1>',
        },
        {
          attachment_id: 'att_2',
          size: 3,
          filename: 'invoice.pdf',
          content_type: 'application/pdf',
        },
      ],
      in_reply_to: '<prev-1@mail.example.com>',
      references: ['<prev-1@mail.example.com>', '<prev-0@mail.example.com>'],
      headers: { From: 'Alice <alice@example.com>', 'X-Custom': 'one' },
      size: 1234,
      created_at: '2026-09-01T10:00:00Z',
    },
  })

  const minBody = JSON.stringify(minimalEvent())
  const validSvix = signHeaders(minBody)
  const validWebhookAlias = signHeaders(minBody, { prefix: 'webhook' })
  const validMixedCase = {
    'Svix-Id': validSvix['svix-id'],
    'SVIX-TIMESTAMP': validSvix['svix-timestamp'],
    'Svix-Signature': validSvix['svix-signature'],
  }
  const rotatedSig = {
    ...validSvix,
    'svix-signature': `v1,${'A'.repeat(43)}= ${validSvix['svix-signature']}`,
  }
  const wrongSig = { ...validSvix, 'svix-signature': `v1,${'A'.repeat(43)}=` }
  const wrongSecretSig = signHeaders(minBody, {
    keyBytes: Buffer.from('other-secret-bytes-000000000000'),
  })
  const staleSig = signHeaders(minBody, { timestamp: FIXED_NOW_SEC - 10_000 })
  const badTs1 = { ...validSvix, 'svix-timestamp': 'not-a-number' }
  const badTs2 = { ...validSvix, 'svix-timestamp': '1700000000abc' }
  const v2Only = {
    ...validSvix,
    'svix-signature': validSvix['svix-signature'].replace('v1,', 'v2,'),
  }
  const tenSecAgo = signHeaders(minBody, { timestamp: FIXED_NOW_SEC - 10 })

  const verify = {
    validSvix: await verifySignature(validSvix, minBody),
    validWebhookAlias: await verifySignature(validWebhookAlias, minBody),
    validMixedCase: await verifySignature(validMixedCase, minBody),
    rotatedSig: await verifySignature(rotatedSig, minBody),
    wrongSig: await verifySignature(wrongSig, minBody),
    wrongSecret: await verifySignature(wrongSecretSig, minBody),
    tamperedBody: await verifySignature(validSvix, minBody.replace('"hi"', '"hacked"')),
    stale: await verifySignature(staleSig, minBody),
    badTs1: await verifySignature(badTs1, minBody),
    badTs2: await verifySignature(badTs2, minBody),
    missingHeaders: await verifySignature({}, minBody),
    v2Only: await verifySignature(v2Only, minBody),
  }

  process.env.AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS = '1'
  verify.tightReplayWindow = await verifySignature(tenSecAgo, minBody)
  delete process.env.AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS

  // Svix documented worked example
  process.env.AGENTMAIL_WEBHOOK_SECRET = 'whsec_' + Buffer.from('a'.repeat(18)).toString('base64')
  const svixWorkedHeaders = {
    'svix-id': 'msg_loFOjxBNrRLzqYUf',
    'svix-timestamp': '1731705121',
    'svix-signature': 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
  }
  const svixWorkedBody = '{"event_type":"ping","data":{"success":true}}'
  verify.svixWorkedExample = await verifySignature(svixWorkedHeaders, svixWorkedBody)

  delete process.env.AGENTMAIL_WEBHOOK_SECRET
  const missingSecretError = await captureError(() => verifySignature(validSvix, minBody))
  process.env.AGENTMAIL_WEBHOOK_SECRET = TEST_SECRET

  // Mock fetch for parse & reply
  const savedFetch = globalThis.fetch
  const recordedCalls = []
  let fetchResponder = async () => {
    throw new Error('unexpected fetch')
  }
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    const headersObj = {}
    if (init.headers) {
      for (const [k, v] of new Headers(init.headers).entries()) {
        headersObj[k.toLowerCase()] = v
      }
    }
    recordedCalls.push({
      method: init.method ?? 'GET',
      url,
      headers: headersObj,
      body: init.body !== undefined ? String(init.body) : null,
    })
    return fetchResponder(url, init)
  }

  try {
    // Full parse with 2 attachment downloads
    fetchResponder = async (url) => {
      if (url === `https://api.agentmail.to${MESSAGE_PATH}/attachments/att_1`) {
        return jsonResponse({
          attachment_id: 'att_1',
          size: 5,
          filename: 'photo.png',
          content_type: 'image/png',
          download_url: 'https://files.agentmail.example/att_1?sig=one',
        })
      }
      if (url === 'https://files.agentmail.example/att_1?sig=one') {
        return new Response(Buffer.from('hello'), { status: 200 })
      }
      if (url === `https://api.agentmail.to${MESSAGE_PATH}/attachments/att_2`) {
        return jsonResponse({
          attachment_id: 'att_2',
          size: 3,
          download_url: 'https://files.agentmail.example/att_2?sig=two',
        })
      }
      if (url === 'https://files.agentmail.example/att_2?sig=two') {
        return new Response(Buffer.from('PDF'), { status: 200 })
      }
      throw new Error(`unexpected url ${url}`)
    }

    const fullEmail = normalizeEmail(await parseWebhookPayload({}, JSON.stringify(fullEvent())))
    const fullFetchCalls = recordedCalls.splice(0)

    // Minimal + from_ + spam variant + skipped bad attachments + created_at fallback
    const fromAltEvent = minimalEvent()
    delete fromAltEvent.message.from
    fromAltEvent.message.from_ = 'Bob <bob@example.com>'
    fromAltEvent.message.timestamp = 'garbage'
    fromAltEvent.message.created_at = '2026-09-02T00:00:00Z'
    fromAltEvent.message.attachments = [{ size: 1 }, 'junk']
    fromAltEvent.event_type = 'message.received.spam'
    const fromAltEmail = normalizeEmail(await parseWebhookPayload({}, fromAltEvent))

    // 1 MB cap hydration + custom base URL with trailing slash
    const hydrateEvent = minimalEvent()
    delete hydrateEvent.message.text
    process.env.AGENTMAIL_BASE_URL = 'https://api.agentmail.eu/'
    fetchResponder = async () =>
      jsonResponse({
        inbox_id: 'ignored',
        message_id: 'ignored',
        subject: 'Big one',
        text: 'hydrated body',
        html: '<p>big</p>',
        headers: { 'X-Big': 'yes' },
      })
    const hydratedEmail = normalizeEmail(await parseWebhookPayload({}, hydrateEvent))
    const hydrateFetchCalls = recordedCalls.splice(0)
    delete process.env.AGENTMAIL_BASE_URL

    // Hydration without API key -> ConfigurationError
    delete process.env.AGENTMAIL_API_KEY
    const missingApiKeyHydrate = await captureError(() => parseWebhookPayload({}, hydrateEvent))
    process.env.AGENTMAIL_API_KEY = TEST_API_KEY

    // Configured inbox mismatch
    process.env.AGENTMAIL_INBOX_ID = 'inbox_other'
    const inboxMismatchError = await captureError(() => parseWebhookPayload({}, minimalEvent()))
    delete process.env.AGENTMAIL_INBOX_ID

    // Parse error cases
    const parseErrors = {
      invalidJson: await captureError(() => parseWebhookPayload({}, 'not json')),
      jsonArray: await captureError(() => parseWebhookPayload({}, '[]')),
      missingEventType: await captureError(() => parseWebhookPayload({}, { message: {} })),
      nonInboundEvent: await captureError(() =>
        parseWebhookPayload({}, { ...minimalEvent(), event_type: 'message.sent' }),
      ),
      missingMessageIds: await captureError(() =>
        parseWebhookPayload(
          {},
          { event_type: 'message.received', message: { inbox_id: INBOX_ID } },
        ),
      ),
    }

    // 429 rate limit during attachment download
    fetchResponder = async () =>
      jsonResponse(
        { name: 'RateLimitError', code: 'rate_limit_exceeded', message: 'Slow down.' },
        { status: 429, headers: { 'retry-after': '12' } },
      )
    const rateLimitError = await captureError(() =>
      parseWebhookPayload({}, JSON.stringify(fullEvent())),
    )
    recordedCalls.splice(0)

    // Reply dispatch via memoized inbox
    const parsedForReply = await parseWebhookPayload({}, minimalEvent())
    fetchResponder = async () =>
      jsonResponse({ message_id: '<reply-1@agentmail.to>', thread_id: 'thd_1' })
    const replyPayload = {
      subject: 'Ignored subject',
      from: 'ignored@example.com',
      textBody: 'We received your request.',
      htmlBody: '<p>We received your request.</p>',
      headers: { 'X-Ticket': 'T-1' },
      attachments: [
        {
          name: 'note.txt',
          contentType: 'text/plain',
          contentBase64: Buffer.from('hello world').toString('base64'),
          contentId: 'cid-1',
        },
        {
          name: 'plain.txt',
          contentType: 'text/plain',
          contentBase64: Buffer.from('plain').toString('base64'),
        },
      ],
    }
    const replyResult = await replyTo(parsedForReply, replyPayload)
    const replyFetchCalls = recordedCalls.splice(0)

    // Reply with unknown inbox after reset
    agentmail._resetInboxMemo()
    const unknownInboxReplyError = await captureError(() =>
      replyTo(parsedForReply, { textBody: 'later' }),
    )

    // Reply with AGENTMAIL_INBOX_ID after reset
    process.env.AGENTMAIL_INBOX_ID = 'inbox_configured'
    fetchResponder = async () => jsonResponse({ message_id: '<reply-2@agentmail.to>' })
    const configuredInboxReply = await replyTo(parsedForReply, { textBody: 'later' })
    const configuredInboxReplyCalls = recordedCalls.splice(0)

    // Reply 401 JSON envelope error
    fetchResponder = async () =>
      jsonResponse(
        {
          name: 'UnauthorizedError',
          code: 'unknown_api_key',
          message: 'API key not recognised.',
          fix: 'Create a new key in the console.',
        },
        { status: 401 },
      )
    const reply401Error = await captureError(() => replyTo(parsedForReply, { textBody: 'x' }))
    recordedCalls.splice(0)

    // Reply 413 non-JSON error
    fetchResponder = async () => new Response('Request entity too large', { status: 413 })
    const reply413Error = await captureError(() => replyTo(parsedForReply, { textBody: 'x' }))
    recordedCalls.splice(0)

    // Reply 429 with HTTP-date Retry-After
    const retryDate = new Date(FIXED_NOW_MS + 30_000).toUTCString()
    fetchResponder = async () =>
      jsonResponse(
        { code: 'rate_limit_exceeded', message: 'Too many requests.' },
        { status: 429, headers: { 'retry-after': retryDate } },
      )
    const reply429DateError = await captureError(() => replyTo(parsedForReply, { textBody: 'x' }))
    recordedCalls.splice(0)

    // Reply with missing API key
    delete process.env.AGENTMAIL_API_KEY
    const replyMissingKeyError = await captureError(() =>
      replyTo(parsedForReply, { textBody: 'x' }),
    )
    delete process.env.AGENTMAIL_INBOX_ID

    return {
      nowMs: FIXED_NOW_MS,
      secretDefinitions: agentmail.agentMailInboundSecretDefinitions,
      supportsReply: supportsReply(),
      fixtures: {
        secret: TEST_SECRET,
        apiKey: TEST_API_KEY,
        inboxId: INBOX_ID,
        messageId: MESSAGE_ID,
        minBody,
        fullEvent: fullEvent(),
        fromAltEvent,
        hydrateEvent,
        replyPayload,
        retryDate,
        headers: {
          validSvix,
          validWebhookAlias,
          validMixedCase,
          rotatedSig,
          wrongSig,
          wrongSecretSig,
          staleSig,
          badTs1,
          badTs2,
          v2Only,
          tenSecAgo,
          svixWorkedHeaders,
          svixWorkedBody,
        },
      },
      verify,
      missingSecretError,
      fullEmail,
      fullFetchCalls,
      fromAltEmail,
      hydratedEmail,
      hydrateFetchCalls,
      missingApiKeyHydrate,
      inboxMismatchError,
      parseErrors,
      rateLimitError,
      replyResult,
      replyFetchCalls,
      unknownInboxReplyError,
      configuredInboxReply,
      configuredInboxReplyCalls,
      reply401Error,
      reply413Error,
      reply429DateError,
      replyMissingKeyError,
      utilities: {
        parseSignatureHeader: agentmail.parseSignatureHeader('v2,other v1,ok ,broken nocomma v1,'),
        normalizeAddressList: {
          single: agentmail.normalizeAddressList(' alice@example.com '),
          mixed: agentmail.normalizeAddressList(['a@x', '', ' b@y ', 42, null]),
          obj: agentmail.normalizeAddressList({ not: 'an address' }),
        },
        lowercaseHeaderMap: agentmail.lowercaseHeaderMap({
          Received: 'one',
          received: 'two',
          'X-Multi': ['a', 'b', 3],
          'X-Num': 7,
        }),
        unwrapMessageId: [
          agentmail.unwrapMessageId('<abc@x>') ?? null,
          agentmail.unwrapMessageId('abc@x') ?? null,
          agentmail.unwrapMessageId('   ') ?? null,
        ],
        parseRetryAfterSeconds: [
          agentmail.parseRetryAfterSeconds('30') ?? null,
          agentmail.parseRetryAfterSeconds(retryDate) ?? null,
          agentmail.parseRetryAfterSeconds('Tue, 01 Sep 2020 09:00:00 GMT') ?? null,
          agentmail.parseRetryAfterSeconds('soon') ?? null,
        ],
      },
    }
  } finally {
    globalThis.fetch = savedFetch
  }
}

// ============================================================================
// 2. Mailgun Inbound (@molecule/api-emails-inbound-mailgun)
// ============================================================================
const runMailgun = async () => {
  resetBonds()
  setProvider(mailgun.provider)

  const sentMails = []
  bond('email', {
    async sendMail(msg) {
      sentMails.push({
        ...msg,
        attachments: msg.attachments?.map((a) => ({
          ...a,
          content: Buffer.isBuffer(a.content) ? a.content.toString('base64') : a.content,
        })),
      })
      return { accepted: [msg.to], rejected: [], messageId: `mg-reply-${sentMails.length}` }
    },
  })

  const TEST_API_KEY = 'key-test-0000'
  const WEBHOOK_KEY = 'whsec-mailgun-signing-key'
  process.env.MAILGUN_API_KEY = TEST_API_KEY
  delete process.env.MAILGUN_WEBHOOK_SIGNING_KEY
  delete process.env.MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS

  const signForm = (fields, key = TEST_API_KEY, ts = FIXED_NOW_SEC, token = 'token-abc') => {
    const signature = createHmac('sha256', key)
      .update(String(ts) + token)
      .digest('hex')
    return new URLSearchParams({ timestamp: String(ts), token, signature, ...fields }).toString()
  }

  const validForm = signForm({ From: 'a@x', Subject: 'hi' })
  const upperSig = createHmac('sha256', TEST_API_KEY)
    .update(String(FIXED_NOW_SEC) + 'tok-upper')
    .digest('hex')
    .toUpperCase()
  const upperForm = new URLSearchParams({
    timestamp: String(FIXED_NOW_SEC),
    token: 'tok-upper',
    signature: upperSig,
  }).toString()
  const wrongSigForm = new URLSearchParams({
    timestamp: String(FIXED_NOW_SEC),
    token: 'tok',
    signature: 'a'.repeat(64),
  }).toString()
  const staleForm = signForm({ Subject: 'old' }, TEST_API_KEY, FIXED_NOW_SEC - 10_000)
  const nonNumericTsForm = new URLSearchParams({
    timestamp: 'not-a-number',
    token: 'tok',
    signature: 'a'.repeat(64),
  }).toString()
  const tenSecAgoForm = signForm({ Subject: 'old' }, TEST_API_KEY, FIXED_NOW_SEC - 10)
  const webhookKeyForm = signForm({ Subject: 'ok' }, WEBHOOK_KEY)

  const verify = {
    valid: await verifySignature({}, validForm),
    upperHex: await verifySignature({}, upperForm),
    wrongSig: await verifySignature({}, wrongSigForm),
    stale: await verifySignature({}, staleForm),
    nonNumericTs: await verifySignature({}, nonNumericTsForm),
    missingFields: await verifySignature({}, 'Subject=hi'),
  }

  process.env.MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS = '1'
  verify.tightReplayWindow = await verifySignature({}, tenSecAgoForm)
  delete process.env.MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS

  process.env.MAILGUN_WEBHOOK_SIGNING_KEY = WEBHOOK_KEY
  verify.prefersWebhookKey_valid = await verifySignature({}, webhookKeyForm)
  verify.prefersWebhookKey_apiKeyRejected = await verifySignature({}, validForm)

  delete process.env.MAILGUN_WEBHOOK_SIGNING_KEY
  delete process.env.MAILGUN_API_KEY
  const missingKeyError = await captureError(() => verifySignature({}, validForm))
  process.env.MAILGUN_API_KEY = TEST_API_KEY

  // Full parse
  const fullFormBody = new URLSearchParams({
    timestamp: '1700000000',
    token: 'tok',
    signature: 'sig',
    From: 'Alice <alice@example.com>',
    To: 'support@helpdesk.example, ops@helpdesk.example',
    Cc: '"Manager, M." <mgr@example.com>',
    Subject: 'Help me please',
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
  }).toString()
  const fullEmail = normalizeEmail(await parseWebhookPayload({}, fullFormBody))

  // Attachments + malformed attachment skipped
  const attachFormBody = new URLSearchParams({
    timestamp: '1700000000',
    Subject: 'with attachments',
    'attachment-count': '3',
    'attachment-1': JSON.stringify({
      name: 'photo.png',
      'content-type': 'image/png',
      size: 1024,
      content: Buffer.from('hello').toString('base64'),
      'content-id': '<inline-1>',
    }),
    'attachment-2': 'not valid json',
    'attachment-3': JSON.stringify({
      name: 'invoice.pdf',
      'content-type': 'application/pdf',
      size: 2048,
      content: Buffer.from('PDF').toString('base64'),
    }),
  }).toString()
  const attachEmail = normalizeEmail(await parseWebhookPayload({}, attachFormBody))

  // Deterministic fallback ID across retries with different tokens
  const noIdFields = {
    timestamp: '1700000000',
    From: 'alice@example.com',
    Subject: 'no message-id',
    'message-headers': JSON.stringify([['Date', 'Mon, 01 Jan 2024 00:00:00 +0000']]),
  }
  const fallbackAttempt1 = new URLSearchParams({ token: 'token-1', ...noIdFields }).toString()
  const fallbackAttempt2 = new URLSearchParams({ token: 'token-2', ...noIdFields }).toString()
  const fallback1 = normalizeEmail(await parseWebhookPayload({}, fallbackAttempt1))
  const fallback2 = normalizeEmail(await parseWebhookPayload({}, fallbackAttempt2))

  // Pre-parsed object body
  const preParsedBody = {
    timestamp: 1700000000,
    From: 'alice@x',
    To: 'bob@y',
    Subject: 'preparsed',
    'body-plain': 'hi',
  }
  const preParsedEmail = normalizeEmail(await parseWebhookPayload({}, preParsedBody))

  // Reply dispatch
  const replySourceEmail = {
    id: 'orig-1',
    from: 'alice@example.com',
    to: ['support@helpdesk.example'],
    subject: 'Help',
    headers: {},
    receivedAt: new Date(FIXED_NOW_MS),
    messageId: 'orig-1',
    references: ['prev-0'],
  }
  const reply1 = await replyTo(replySourceEmail, {
    textBody: 'We received your request.',
    htmlBody: '<p>We received your request.</p>',
    headers: { 'X-Custom': 'val' },
    attachments: [
      {
        name: 'note.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from('hello world').toString('base64'),
        contentId: 'cid-1',
      },
    ],
  })
  const reply2 = await replyTo(
    {
      id: 'o2',
      from: 'a@x',
      to: ['b@y'],
      subject: 'S',
      headers: {},
      receivedAt: new Date(FIXED_NOW_MS),
    },
    { from: 'override@desk.example', subject: 'Custom Subject', textBody: 'hi' },
  )
  const missingFromReplyError = await captureError(() =>
    replyTo(
      {
        id: 'o3',
        from: 'a@x',
        to: [],
        subject: 'S',
        headers: {},
        receivedAt: new Date(FIXED_NOW_MS),
      },
      { textBody: 'hi' },
    ),
  )

  // Edge case: duplicate form keys (first wins) + quoted comma address + malformed message-headers entries
  const edgeFormBody =
    'timestamp=1700000000&From=a%40x&From=b%40y&To=%22Bob%2C+Jr.%22+%3Cb%40y%3E%2C+Alice+%3Ca%40x%3E%2C+c%40z&message-headers=' +
    encodeURIComponent(JSON.stringify([['only-name'], [42, 'v'], ['X-A', '1'], ['x-a', '2']]))
  const edgeEmail = normalizeEmail(await parseWebhookPayload({}, edgeFormBody))

  return {
    nowMs: FIXED_NOW_MS,
    secretDefinitions: mailgun.mailgunInboundSecretDefinitions,
    supportsReply: supportsReply(),
    fixtures: {
      apiKey: TEST_API_KEY,
      webhookKey: WEBHOOK_KEY,
      validForm,
      upperForm,
      wrongSigForm,
      staleForm,
      nonNumericTsForm,
      tenSecAgoForm,
      webhookKeyForm,
      fullFormBody,
      attachFormBody,
      fallbackAttempt1,
      fallbackAttempt2,
      preParsedBody,
      edgeFormBody,
    },
    verify,
    missingKeyError,
    fullEmail,
    attachEmail,
    fallback1,
    fallback2,
    preParsedEmail,
    edgeEmail,
    reply1,
    reply2,
    sentMails,
    missingFromReplyError,
  }
}

// ============================================================================
// 3. AWS SES Inbound (@molecule/api-emails-inbound-ses)
// ============================================================================
const buildSelfSignedCert = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sns-contract-cert-'))
  try {
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '365',
        '-subj',
        '/CN=test-sns-contract',
      ],
      { stdio: 'pipe' },
    )
    return {
      certPem: readFileSync(certPath, 'utf8'),
      privateKeyPem: readFileSync(keyPath, 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const runSes = async () => {
  resetBonds()
  setProvider(ses.provider)
  ses._resetSigningCertCache()

  const sentMails = []
  bond('email', {
    async sendMail(msg) {
      sentMails.push({
        ...msg,
        attachments: msg.attachments?.map((a) => ({
          ...a,
          content: Buffer.isBuffer(a.content) ? a.content.toString('base64') : a.content,
        })),
      })
      return { accepted: [msg.to], rejected: [], messageId: `ses-reply-${sentMails.length}` }
    },
  })

  const { certPem, privateKeyPem } = buildSelfSignedCert()
  const ALLOWED_CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem'
  const DEFAULT_TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:ses-inbound'
  const DEFAULT_ACCOUNT_ID = '123456789012'

  const buildSignedSns = (opts = {}) => {
    const Type = opts.Type ?? 'Notification'
    const Message = opts.Message ?? 'msg-body'
    const MessageId = opts.MessageId ?? 'mid-1'
    const Subject = opts.Subject
    const Timestamp = opts.Timestamp ?? '2024-01-01T00:00:00Z'
    const TopicArn = opts.TopicArn ?? DEFAULT_TOPIC_ARN
    const Token = opts.Token
    const SubscribeURL = opts.SubscribeURL
    const SigningCertURL = opts.certUrl ?? ALLOWED_CERT_URL
    const SignatureVersion = opts.SignatureVersion ?? '1'

    const payload = {
      Type,
      MessageId,
      TopicArn,
      Message,
      Timestamp,
      SignatureVersion,
      SigningCertURL,
    }
    if (Subject !== undefined) payload.Subject = Subject
    if (Token !== undefined) payload.Token = Token
    if (SubscribeURL !== undefined) payload.SubscribeURL = SubscribeURL

    const canonical = ses.buildSnsCanonicalString(payload)
    const algo = SignatureVersion === '2' ? 'RSA-SHA256' : 'RSA-SHA1'
    payload.Signature = createSign(algo)
      .update(canonical, 'utf8')
      .sign(privateKeyPem)
      .toString('base64')
    return { payload, body: JSON.stringify(payload) }
  }

  const savedFetch = globalThis.fetch
  let certFetchCount = 0
  let certResponder = async () => new Response(certPem, { status: 200 })
  globalThis.fetch = async (input) => {
    certFetchCount += 1
    return certResponder(String(input))
  }

  try {
    const notifV1 = buildSignedSns({ Subject: 'hello', SignatureVersion: '1' })
    const notifV2 = buildSignedSns({ SignatureVersion: '2' })
    const subConfirm = buildSignedSns({
      Type: 'SubscriptionConfirmation',
      Token: 'tok-1',
      SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription',
      SignatureVersion: '1',
    })
    const wrongSigPayload = {
      ...notifV1.payload,
      Signature: Buffer.from('bogus').toString('base64'),
    }
    const wrongSigBody = JSON.stringify(wrongSigPayload)
    const badVersionPayload = { ...notifV1.payload, SignatureVersion: '99' }
    const badVersionBody = JSON.stringify(badVersionPayload)
    const foreignTopic = buildSignedSns({
      TopicArn: 'arn:aws:sns:eu-west-1:999999999999:attacker-topic',
    })
    const shortAccount = buildSignedSns({ TopicArn: 'arn:aws:sns:us-east-1:123:ses-inbound' })
    const attackerUrl = buildSignedSns({ certUrl: 'https://attacker.example/cert.pem' })
    const s3Url = buildSignedSns({
      certUrl: 'https://sns.s3-us-west-2.amazonaws.com/evil.pem',
    })
    const pathSpoof = buildSignedSns({
      certUrl: `https://sns.us-east-1.amazonaws.com/${DEFAULT_ACCOUNT_ID}/SimpleNotificationService-x.pem`,
      TopicArn: 'arn:aws:sns:us-east-1:0:ses-inbound',
    })

    // Fail-closed when neither pin configured
    delete process.env.AWS_SES_INBOUND_TOPIC_ARN
    delete process.env.AWS_SES_INBOUND_ACCOUNT_ID
    const failClosedError = await captureError(() => verifySignature({}, notifV1.body))

    // Whitespace-only pins also fail-closed
    process.env.AWS_SES_INBOUND_TOPIC_ARN = '   '
    process.env.AWS_SES_INBOUND_ACCOUNT_ID = ''
    const whitespacePinError = await captureError(() => verifySignature({}, notifV1.body))

    // Topic ARN pin
    process.env.AWS_SES_INBOUND_TOPIC_ARN = DEFAULT_TOPIC_ARN
    delete process.env.AWS_SES_INBOUND_ACCOUNT_ID
    certFetchCount = 0
    const verify = {
      validV1: await verifySignature({}, notifV1.body),
      validV2Cached: await verifySignature({}, notifV2.body),
      fetchCountAfterTwoValid: certFetchCount,
      validSubConfirm: await verifySignature({}, subConfirm.body),
      wrongSig: await verifySignature({}, wrongSigBody),
      badJson: await verifySignature({}, 'not json'),
      missingFields: await verifySignature({}, JSON.stringify({ Type: 'Notification' })),
      badVersion: await verifySignature({}, badVersionBody),
      foreignTopic: await verifySignature({}, foreignTopic.body),
      attackerUrl: await verifySignature({}, attackerUrl.body),
      s3Url: await verifySignature({}, s3Url.body),
    }

    // Cert fetch failure cases (uncached)
    ses._resetSigningCertCache()
    certResponder = async () => new Response('', { status: 500 })
    verify.certHttp500 = await verifySignature({}, notifV1.body)

    ses._resetSigningCertCache()
    certResponder = async () => new Response('not-a-cert', { status: 200 })
    verify.certNotPem = await verifySignature({}, notifV1.body)

    ses._resetSigningCertCache()
    certResponder = async () => {
      throw new Error('network timeout')
    }
    verify.certNetworkError = await verifySignature({}, notifV1.body)

    // Account ID pin
    ses._resetSigningCertCache()
    certResponder = async () => new Response(certPem, { status: 200 })
    delete process.env.AWS_SES_INBOUND_TOPIC_ARN
    process.env.AWS_SES_INBOUND_ACCOUNT_ID = DEFAULT_ACCOUNT_ID
    verify.accountPinValid = await verifySignature({}, notifV1.body)
    verify.accountPinForeign = await verifySignature({}, foreignTopic.body)
    verify.accountPinShort = await verifySignature({}, shortAccount.body)
    verify.accountPinPathSpoof = await verifySignature({}, pathSpoof.body)

    // URL allowlist matrix
    const certUrlCases = [
      'https://sns.us-west-2.amazonaws.com/SimpleNotificationService-f3ecfb7224c7233fe7bb5f59f96de52f.pem',
      'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abcd.pem',
      'https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abcd.pem',
      'https://sns.ap-southeast-5.amazonaws.com/SimpleNotificationService-abcd.pem',
      'https://sns.us-gov-west-1.amazonaws.com/SimpleNotificationService-abcd.pem',
      'https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-abcd.pem',
      'http://sns.us-east-1.amazonaws.com/SimpleNotificationService.pem',
      'https://attacker-bucket.s3.us-east-1.amazonaws.com/SimpleNotificationService-x.pem',
      'https://sns.s3-us-west-2.amazonaws.com/evil.pem',
      'https://abc123.execute-api.us-east-1.amazonaws.com/prod/cert.pem',
      'https://sns.us-east-1.amazonaws.com@evil.example/x.pem',
      'https://sns.us-east-1.amazonaws.com.evil.example/x.pem',
      'https://sns.amazonaws.com/x.pem',
      'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-x',
      'https://sns.us-east-1.amazonaws.com/',
      'not-a-url',
      '',
    ]
    process.env.AWS_SNS_SIGNING_CERT_HOSTNAME_SUFFIXES = '.amazonaws.com,.example.test'
    const certUrlAllowlist = Object.fromEntries(
      certUrlCases.map((u) => [u, ses.isAllowedSigningCertUrl(u)]),
    )
    delete process.env.AWS_SNS_SIGNING_CERT_HOSTNAME_SUFFIXES

    // Parse: raw RFC 822 plain text
    const rawPlain = [
      'From: Alice <alice@example.com>',
      'To: Support <support@helpdesk.example>, ops@helpdesk.example',
      'Cc: "Manager, M." <mgr@example.com>',
      'Subject: Help me please',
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

    const snsPlainBody = JSON.stringify({
      Type: 'Notification',
      MessageId: 'sns-1',
      TopicArn: DEFAULT_TOPIC_ARN,
      Message: JSON.stringify({
        notificationType: 'Received',
        mail: {
          timestamp: '2024-01-01T00:00:00Z',
          source: 'alice@example.com',
          messageId: 'ses-amzn-1',
          destination: ['support@helpdesk.example'],
        },
        content: Buffer.from(rawPlain, 'utf8').toString('base64'),
      }),
      Timestamp: '2024-01-01T00:00:00Z',
      SignatureVersion: '1',
      Signature: 'x',
      SigningCertURL: ALLOWED_CERT_URL,
    })
    const parsedPlain = normalizeEmail(await parseWebhookPayload({}, snsPlainBody))

    // Parse: multipart/mixed + multipart/alternative + RFC 2047 subject + attachment + inline CID
    const bMix = 'MIX-BOUNDARY-1'
    const bAlt = 'ALT-BOUNDARY-1'
    const rawMultipart = [
      'From: "Alice Smith" <alice@example.com>',
      'To: support@helpdesk.example',
      'Subject: =?UTF-8?B?SGVsbG8gV29ybGQ=?=',
      'Message-ID: <multi-1@mail.example.com>',
      'Date: Mon, 01 Jan 2024 00:00:00 +0000',
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${bMix}"`,
      '',
      `--${bMix}`,
      `Content-Type: multipart/alternative; boundary="${bAlt}"`,
      '',
      `--${bAlt}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Plain=20text=20body',
      `--${bAlt}`,
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>HTML body</p>',
      `--${bAlt}--`,
      `--${bMix}`,
      'Content-Type: application/pdf; name="doc.pdf"',
      'Content-Disposition: attachment; filename="doc.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('PDFDATA', 'utf8').toString('base64'),
      `--${bMix}`,
      'Content-Type: image/png; name="logo.png"',
      'Content-Disposition: inline; filename="logo.png"',
      'Content-ID: <img-1@example.com>',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('PNGDATA', 'utf8').toString('base64'),
      `--${bMix}--`,
      '',
    ].join('\r\n')

    const snsMultipartObj = {
      Type: 'Notification',
      MessageId: 'sns-multi',
      TopicArn: DEFAULT_TOPIC_ARN,
      Message: JSON.stringify({
        notificationType: 'Received',
        mail: {
          timestamp: '2024-03-04T05:06:07Z',
          source: 'alice@example.com',
          messageId: 'ses-multi-1',
          destination: ['support@helpdesk.example'],
        },
        content: Buffer.from(rawMultipart, 'utf8').toString('base64'),
      }),
      Timestamp: '2024-03-04T05:06:07Z',
      SignatureVersion: '2',
      Signature: 'x',
      SigningCertURL: ALLOWED_CERT_URL,
    }
    const parsedMultipart = normalizeEmail(await parseWebhookPayload({}, snsMultipartObj))

    // Parse: header-only SES notification
    const snsHeaderOnlyBody = JSON.stringify({
      Type: 'Notification',
      MessageId: 'sns-2',
      TopicArn: DEFAULT_TOPIC_ARN,
      Message: JSON.stringify({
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
      Timestamp: '2024-02-02T03:04:05Z',
      SignatureVersion: '1',
      Signature: 'x',
      SigningCertURL: ALLOWED_CERT_URL,
    })
    const parsedHeaderOnly = normalizeEmail(await parseWebhookPayload({}, snsHeaderOnlyBody))

    // Parse: SubscriptionConfirmation
    const parsedSubConfirm = normalizeEmail(await parseWebhookPayload({}, subConfirm.body))

    // Parse error cases
    const parseErrors = {
      invalidJson: await captureError(() => parseWebhookPayload({}, 'not json')),
      notSns: await captureError(() => parseWebhookPayload({}, JSON.stringify({ foo: 'bar' }))),
      badMessageJson: await captureError(() =>
        parseWebhookPayload(
          {},
          JSON.stringify({
            Type: 'Notification',
            MessageId: 'sns-bad',
            TopicArn: DEFAULT_TOPIC_ARN,
            Message: 'not-json',
            Timestamp: '2024-01-01T00:00:00Z',
            SignatureVersion: '1',
            Signature: 'x',
            SigningCertURL: ALLOWED_CERT_URL,
          }),
        ),
      ),
      missingMail: await captureError(() =>
        parseWebhookPayload(
          {},
          JSON.stringify({
            Type: 'Notification',
            MessageId: 'sns-nomail',
            TopicArn: DEFAULT_TOPIC_ARN,
            Message: JSON.stringify({ notificationType: 'Received' }),
            Timestamp: '2024-01-01T00:00:00Z',
            SignatureVersion: '1',
            Signature: 'x',
            SigningCertURL: ALLOWED_CERT_URL,
          }),
        ),
      ),
    }

    // Reply dispatch
    const reply1 = await replyTo(
      {
        id: 'orig-1',
        from: 'alice@example.com',
        to: ['support@helpdesk.example'],
        subject: 'Help',
        headers: {},
        receivedAt: new Date(FIXED_NOW_MS),
        messageId: 'orig-1',
        references: ['prev-0'],
      },
      {
        textBody: 'We received your request.',
        htmlBody: '<p>We received your request.</p>',
        attachments: [
          {
            name: 'note.txt',
            contentType: 'text/plain',
            contentBase64: Buffer.from('hello world').toString('base64'),
            contentId: 'cid-1',
          },
        ],
      },
    )
    const reply2 = await replyTo(
      {
        id: 'o2',
        from: 'a@x',
        to: ['b@y'],
        subject: 'S',
        headers: {},
        receivedAt: new Date(FIXED_NOW_MS),
      },
      { from: 'override@desk.example', subject: 'Override Subj', textBody: 'hi' },
    )
    const missingFromReplyError = await captureError(() =>
      replyTo(
        {
          id: 'o3',
          from: 'a@x',
          to: [],
          subject: 'S',
          headers: {},
          receivedAt: new Date(FIXED_NOW_MS),
        },
        { textBody: 'hi' },
      ),
    )

    return {
      secretDefinitions: ses.emailsInboundSesSecretDefinitions,
      supportsReply: supportsReply(),
      fixtures: {
        certPem,
        allowedCertUrl: ALLOWED_CERT_URL,
        topicArn: DEFAULT_TOPIC_ARN,
        accountId: DEFAULT_ACCOUNT_ID,
        notifV1Body: notifV1.body,
        notifV2Body: notifV2.body,
        subConfirmBody: subConfirm.body,
        wrongSigBody,
        badVersionBody,
        foreignTopicBody: foreignTopic.body,
        shortAccountBody: shortAccount.body,
        attackerUrlBody: attackerUrl.body,
        s3UrlBody: s3Url.body,
        pathSpoofBody: pathSpoof.body,
        snsPlainBody,
        snsMultipartObj,
        snsHeaderOnlyBody,
      },
      failClosedError,
      whitespacePinError,
      verify,
      certUrlAllowlist,
      canonicalNotif: ses.buildSnsCanonicalString(notifV1.payload),
      canonicalSubConfirm: ses.buildSnsCanonicalString(subConfirm.payload),
      parsedPlain,
      parsedMultipart,
      parsedHeaderOnly,
      parsedSubConfirm,
      parseErrors,
      reply1,
      reply2,
      sentMails,
      missingFromReplyError,
    }
  } finally {
    globalThis.fetch = savedFetch
  }
}

try {
  const result = {
    agentmail: await runAgentMail(),
    mailgun: await runMailgun(),
    ses: await runSes(),
  }
  process.stdout.write(JSON.stringify(result))
} finally {
  Date.now = realDateNow
}
