import { createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import * as channelCore from '@molecule/api-channel'
import { createProvider as createDiscord } from '@molecule/api-channel-discord'
import { createProvider as createMessenger } from '@molecule/api-channel-messenger'
import { createProvider as createSlack } from '@molecule/api-channel-slack'
import { createProvider as createTelegram } from '@molecule/api-channel-telegram'
import { createProvider as createWhatsApp } from '@molecule/api-channel-whatsapp'
import { LogLevel, WebClient } from '@slack/web-api'

const target = process.argv[2]

async function captureError(fn) {
  try {
    await fn()
    return null
  } catch (err) {
    return { type: err?.constructor?.name ?? typeof err, message: err?.message ?? String(err) }
  }
}

function captureSyncError(fn) {
  try {
    fn()
    return null
  } catch (err) {
    return { type: err?.constructor?.name ?? typeof err, message: err?.message ?? String(err) }
  }
}

function makeResponse(spec) {
  const status = spec.status ?? 200
  const rawBody = typeof spec.raw === 'string' ? spec.raw : JSON.stringify(spec.body ?? {})
  return new Response(rawBody, {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function withMockFetch(responders, fn) {
  const calls = []
  let idx = 0
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: typeof init.body === 'string' ? init.body : null,
      redirect: init.redirect ?? null,
    })
    const spec = responders[idx++]
    if (spec?.throw) {
      throw new Error(spec.throw)
    }
    return makeResponse(spec ?? { status: 200, body: {} })
  }
  try {
    const result = await fn()
    return { result, calls }
  } finally {
    globalThis.fetch = original
  }
}

async function runDiscord() {
  const botToken = 'discord-secret-tok-999'
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  const publicKeyHex = Buffer.from(der.subarray(der.length - 32)).toString('hex')
  const wrongPair = generateKeyPairSync('ed25519')

  const signDiscord = (key, body, ts) => {
    const sig = cryptoSign(
      null,
      Buffer.concat([Buffer.from(ts, 'utf8'), Buffer.from(body, 'utf8')]),
      key,
    )
    return Buffer.from(sig).toString('hex')
  }

  const outboundCases = [
    {
      to: '123456',
      message: { kind: 'text', text: 'hello discord' },
      response: { status: 200, body: { id: 'msg-1', timestamp: '2026-05-01T01:02:03.000Z' } },
    },
    {
      to: 'chan/99',
      message: {
        kind: 'rich',
        text: 'Pick one',
        buttons: [
          { label: 'Approve', value: 'approve' },
          { label: 'Reject', value: 'reject' },
        ],
        thread_id: 'thr-42',
      },
      response: { status: 200, body: { id: 'msg-2', timestamp: '2026-05-01T02:03:04.500Z' } },
    },
    {
      to: 'chan-media',
      message: {
        kind: 'media',
        attachments: [
          { url: 'https://cdn.example/p.png', contentType: 'image/png', caption: 'a picture' },
          { url: 'https://cdn.example/d.pdf', contentType: 'application/pdf' },
          { filename: 'raw.bin' },
        ],
      },
      response: { status: 200, body: { id: 'msg-3', timestamp: '2026-05-01T03:00:00.000Z' } },
    },
    {
      to: 'chan-empty',
      message: { kind: 'text' },
      response: { status: 200, body: { id: 'msg-4' } },
    },
  ]

  const provider = createDiscord({
    botToken,
    publicKey: publicKeyHex,
    apiBaseUrl: 'https://discord.test/api/v10',
  })
  channelCore.setProvider('discord', provider)
  const bonded = channelCore.requireProviderByName('discord')

  const { result: sendResults, calls: sendCalls } = await withMockFetch(
    outboundCases.map((c) => c.response),
    async () => {
      const out = []
      for (const c of outboundCases) {
        out.push(await bonded.sendMessage(c.to, c.message))
      }
      return out
    },
  )

  const restCalls = []
  const restProvider = createDiscord({
    rest: {
      async post(route, options) {
        restCalls.push({ route, body: options.body })
        return { id: 'rest-1', timestamp: '2026-05-02T00:00:00.000Z' }
      },
    },
  })
  const restResult = await restProvider.sendMessage('888', { kind: 'text', text: 'via rest' })

  const errorResponders = [
    { status: 401, body: { message: `Unauthorized ${botToken}` } },
    { status: 302, body: {} },
    { status: 200, raw: 'not-json' },
    { status: 200, body: [1, 2] },
    { throw: `ECONNREFUSED Bot ${botToken}` },
  ]
  const { result: httpErrors } = await withMockFetch(errorResponders, async () => {
    const out = []
    for (let i = 0; i < errorResponders.length; i++) {
      out.push(await captureError(() => bonded.sendMessage('123', { kind: 'text', text: 'hi' })))
    }
    return out
  })

  const validationErrors = {
    emptyTo: await captureError(() => bonded.sendMessage('', { kind: 'text', text: 'hi' })),
    missingToken: await captureError(() =>
      createDiscord({}).sendMessage('123', { kind: 'text', text: 'hi' }),
    ),
  }

  const ts = '1700000000'
  const sigBody = '{"type":1,"emoji":"🚀"}'
  const validSig = signDiscord(privateKey, sigBody, ts)
  const wrongKeySig = signDiscord(wrongPair.privateKey, sigBody, ts)

  const webhookCases = [
    {
      name: 'valid',
      headers: { 'x-signature-ed25519': validSig, 'x-signature-timestamp': ts },
      body: sigBody,
    },
    {
      name: 'upperHeadersAndWhitespace',
      headers: { 'X-Signature-Ed25519': `  ${validSig}  `, 'X-Signature-Timestamp': ts },
      body: sigBody,
    },
    {
      name: 'tamperedBody',
      headers: { 'x-signature-ed25519': validSig, 'x-signature-timestamp': ts },
      body: '{"type":99}',
    },
    {
      name: 'tamperedTs',
      headers: { 'x-signature-ed25519': validSig, 'x-signature-timestamp': '1700000001' },
      body: sigBody,
    },
    {
      name: 'wrongKey',
      headers: { 'x-signature-ed25519': wrongKeySig, 'x-signature-timestamp': ts },
      body: sigBody,
    },
    { name: 'missingSig', headers: { 'x-signature-timestamp': ts }, body: sigBody },
    { name: 'missingTs', headers: { 'x-signature-ed25519': validSig }, body: sigBody },
    {
      name: 'trailingNonHex',
      headers: { 'x-signature-ed25519': `${validSig}zzzz`, 'x-signature-timestamp': ts },
      body: sigBody,
    },
    {
      name: 'shortSig',
      headers: { 'x-signature-ed25519': 'ab'.repeat(10), 'x-signature-timestamp': ts },
      body: sigBody,
    },
  ]
  const webhookResults = {}
  for (const c of webhookCases) {
    webhookResults[c.name] = bonded.verifyWebhookSignature(c.headers, c.body)
  }
  webhookResults.noPublicKey = createDiscord({}).verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )
  webhookResults.malformedPublicKey = createDiscord({
    publicKey: 'not-hex',
  }).verifyWebhookSignature(webhookCases[0].headers, webhookCases[0].body)

  const inboundPayloads = {
    slash: { type: 2, channel_id: 'C1', member: { user: { id: 'U1' } }, data: { name: 'help' } },
    componentWithAttachments: {
      type: 3,
      channel: { id: 'C2' },
      user: { id: 'U2' },
      data: { custom_id: 'btn-yes' },
      message: {
        attachments: [{ filename: 'a.png', content_type: 'image/png', url: 'https://cdn/a.png' }],
      },
    },
    rawContent: { type: 0, channel_id: 'C3', author: { id: 'U3' }, content: 'gateway hello' },
    modalSubmit: { type: 5, channel_id: 'C4', user: { id: 'U4' } },
  }
  const inboundResults = {}
  for (const [k, p] of Object.entries(inboundPayloads)) {
    inboundResults[k] = bonded.parseInbound(p)
  }
  const inboundErrors = {
    nullPayload: captureSyncError(() => bonded.parseInbound(null)),
    stringPayload: captureSyncError(() => bonded.parseInbound('str')),
    numberPayload: captureSyncError(() => bonded.parseInbound(42)),
  }

  // Env var fallback
  process.env.CHANNEL_DISCORD_BOT_TOKEN = 'env-discord-tok'
  process.env.CHANNEL_DISCORD_PUBLIC_KEY = publicKeyHex
  const envProvider = createDiscord({ apiBaseUrl: 'https://discord.test/api/v10' })
  const { calls: envCalls } = await withMockFetch(
    [{ status: 200, body: { id: 'env-1', timestamp: '2026-05-01T00:00:00.000Z' } }],
    async () => {
      await envProvider.sendMessage('C9', { kind: 'text', text: 'env' })
    },
  )
  const envVerify = envProvider.verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  return {
    name: bonded.name,
    features: bonded.listSupportedFeatures(),
    publicKeyHex,
    botToken,
    outboundCases,
    sendCalls,
    sendResults,
    restCalls,
    restResult,
    httpErrors,
    validationErrors,
    webhookCases,
    webhookResults,
    inboundPayloads,
    inboundResults,
    inboundErrors,
    envAuth: envCalls[0].headers.Authorization,
    envVerify,
  }
}

async function runMessenger() {
  const token = 'EAA_MESSENGER_SECRET+TOK/1'
  const appSecret = 'messenger-app-secret-42'

  const signHub = (secret, body) =>
    `sha256=${createHmac('sha256', secret).update(Buffer.from(body, 'utf8')).digest('hex')}`

  const outboundCases = [
    {
      to: 'psid-1',
      message: { kind: 'text', text: 'hello messenger' },
      response: { status: 200, body: { recipient_id: 'psid-1', message_id: 'mid.1' } },
    },
    {
      to: 'psid-2',
      message: {
        kind: 'rich',
        text: 'Choose',
        buttons: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
      },
      response: { status: 200, body: { message_id: 'mid.2' } },
    },
    {
      to: 'psid-3',
      message: {
        kind: 'rich',
        text: 'Pick 1 of 4',
        buttons: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
          { label: 'C', value: 'c' },
          { label: 'D', value: 'd' },
        ],
      },
      response: { status: 200, body: { message_id: 'mid.3' } },
    },
    {
      to: 'psid-4',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://example.com/x.png', contentType: 'image/png' }],
      },
      response: { status: 200, body: { message_id: 'mid.4' } },
    },
    {
      to: 'psid-5',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://example.com/clip.mp4', filename: 'clip.mp4' }],
      },
      response: { status: 200, body: { message_id: 'mid.5' } },
    },
    {
      to: 'psid-6',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://example.com/voice.mp3', filename: 'voice.mp3' }],
      },
      response: { status: 200, body: { message_id: 'mid.6' } },
    },
    {
      to: 'psid-7',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://example.com/doc.pdf', contentType: 'application/pdf' }],
      },
      response: { status: 200, body: { message_id: 'mid.7' } },
    },
    {
      to: 'psid-8',
      message: {
        kind: 'media',
        attachments: [{ contentType: 'image/jpeg' }],
      },
      response: { status: 200, body: { message_id: 'mid.8' } },
    },
    {
      to: 'psid-9',
      message: { kind: 'text' },
      response: { status: 200, body: {} },
    },
  ]

  const provider = createMessenger({
    pageAccessToken: token,
    appSecret,
    apiBaseUrl: 'https://graph.test/',
    apiVersion: 'v21.0',
    defaultMessagingType: 'UPDATE',
  })
  channelCore.setProvider('messenger', provider)
  const bonded = channelCore.requireProviderByName('messenger')

  const { result: sendResults, calls: sendCalls } = await withMockFetch(
    outboundCases.map((c) => c.response),
    async () => {
      const out = []
      for (const c of outboundCases) {
        out.push(await bonded.sendMessage(c.to, c.message))
      }
      return out
    },
  )

  const errorResponders = [
    { status: 400, body: { error: { message: `Invalid token ${token}`, code: 190 } } },
    { status: 200, body: { error: { message: 'rejected' } } },
    { status: 200, raw: '{broken' },
    { status: 200, body: [] },
    { throw: `ENOTFOUND graph.facebook.com?access_token=${token}` },
  ]
  const { result: httpErrors } = await withMockFetch(errorResponders, async () => {
    const out = []
    for (let i = 0; i < errorResponders.length; i++) {
      out.push(await captureError(() => bonded.sendMessage('psid-1', { kind: 'text', text: 'hi' })))
    }
    return out
  })

  const validationErrors = {
    emptyTo: await captureError(() => bonded.sendMessage('', { kind: 'text', text: 'hi' })),
    missingToken: await captureError(() =>
      createMessenger({}).sendMessage('psid-1', { kind: 'text', text: 'hi' }),
    ),
  }

  const body = '{"object":"page","entry":[{"id":"p1","text":"🚀"}]}'
  const validSig = signHub(appSecret, body)
  const upperSig = `  sha256=${validSig.slice(7).toUpperCase()}  `
  const webhookCases = [
    { name: 'valid', headers: { 'x-hub-signature-256': validSig }, body },
    { name: 'upperHeaderAndHex', headers: { 'X-Hub-Signature-256': upperSig }, body },
    { name: 'wrongSecret', headers: { 'x-hub-signature-256': signHub('wrong', body) }, body },
    {
      name: 'tamperedBody',
      headers: { 'x-hub-signature-256': validSig },
      body: '{"object":"page","entry":[]}',
    },
    { name: 'missingHeader', headers: {}, body },
    { name: 'bogusHeader', headers: { 'x-hub-signature-256': 'bogus' }, body },
    { name: 'sha1Header', headers: { 'x-hub-signature-256': 'sha1=abcd' }, body },
    { name: 'nonHexHeader', headers: { 'x-hub-signature-256': 'sha256=zzzz' }, body },
  ]
  const webhookResults = {}
  for (const c of webhookCases) {
    webhookResults[c.name] = bonded.verifyWebhookSignature(c.headers, c.body)
  }
  webhookResults.noSecret = createMessenger({ pageAccessToken: token }).verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  const inboundPayloads = {
    text: {
      object: 'page',
      entry: [
        {
          id: 'p1',
          messaging: [
            { sender: { id: 'u1' }, timestamp: 1700000000123, message: { mid: 'm1', text: 'hi' } },
          ],
        },
      ],
    },
    quickReply: {
      object: 'page',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'u2' },
              timestamp: 1700000000000,
              message: { text: 'Label', quick_reply: { payload: 'QR_VAL' } },
            },
          ],
        },
      ],
    },
    attachments: {
      object: 'page',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'u3' },
              timestamp: 1700000000000,
              message: {
                attachments: [
                  { type: 'image', payload: { url: 'https://example.com/a.jpg' } },
                  { type: 'video', payload: { url: 'https://example.com/b.mp4' } },
                  { type: 'audio', payload: { url: 'https://example.com/c.mp3' } },
                  { type: 'file', payload: { url: 'https://example.com/d.pdf' } },
                  { type: 'location', payload: {} },
                ],
              },
            },
          ],
        },
      ],
    },
    postbackPayload: {
      object: 'page',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'u4' },
              timestamp: 1700000000000,
              postback: { title: 'Go', payload: 'GO_PAYLOAD' },
            },
          ],
        },
      ],
    },
    postbackTitleFallback: {
      object: 'page',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'u5' },
              timestamp: 1700000000000,
              postback: { title: 'Fallback Title' },
            },
          ],
        },
      ],
    },
    delivery: {
      object: 'page',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'u6' },
              timestamp: 1700000000000,
              delivery: { mids: ['m1'], watermark: 1700000000000 },
            },
          ],
        },
      ],
    },
    read: {
      object: 'page',
      entry: [
        {
          messaging: [
            { sender: { id: 'u7' }, timestamp: 1700000000000, read: { watermark: 1700000000000 } },
          ],
        },
      ],
    },
  }
  const inboundResults = {}
  for (const [k, p] of Object.entries(inboundPayloads)) {
    inboundResults[k] = bonded.parseInbound(p)
  }
  const inboundErrors = {
    nullPayload: captureSyncError(() => bonded.parseInbound(null)),
    stringPayload: captureSyncError(() => bonded.parseInbound('hi')),
    arrayPayload: captureSyncError(() => bonded.parseInbound([])),
    noEntry: captureSyncError(() => bonded.parseInbound({ object: 'page', entry: [] })),
    noMessaging: captureSyncError(() =>
      bonded.parseInbound({ object: 'page', entry: [{ id: 'p1' }] }),
    ),
    unknownVariant: captureSyncError(() =>
      bonded.parseInbound({ object: 'page', entry: [{ messaging: [{ sender: { id: 'a' } }] }] }),
    ),
  }

  process.env.CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN = 'EAA_ENV_TOKEN'
  process.env.CHANNEL_MESSENGER_APP_SECRET = appSecret
  const envProvider = createMessenger({ apiBaseUrl: 'https://graph.test' })
  const { calls: envCalls } = await withMockFetch(
    [{ status: 200, body: { message_id: 'mid.env' } }],
    async () => {
      await envProvider.sendMessage('psid-env', { kind: 'text', text: 'env' })
    },
  )
  const envVerify = envProvider.verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  return {
    name: bonded.name,
    features: bonded.listSupportedFeatures(),
    token,
    appSecret,
    outboundCases,
    sendCalls,
    sendResults,
    httpErrors,
    validationErrors,
    webhookCases,
    webhookResults,
    inboundPayloads,
    inboundResults,
    inboundErrors,
    envUrl: envCalls[0].url,
    envBody: JSON.parse(envCalls[0].body),
    envVerify,
  }
}

async function runSlack() {
  const botToken = 'xoxb-slack-secret-999'
  const signingSecret = 'slack-signing-secret-42'

  const outboundCases = [
    {
      to: 'C123',
      message: { kind: 'text', text: 'hello slack' },
      response: { ok: true, ts: '1700000000.123456' },
    },
    {
      to: 'C123',
      message: {
        kind: 'rich',
        text: 'Pick one',
        buttons: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
        thread_id: '1699999000.000001',
      },
      response: { ok: true, ts: '1700000001.000100' },
    },
    {
      to: 'C123',
      message: {
        kind: 'rich',
        buttons: [{ label: 'OnlyBtn', value: 'only' }],
      },
      response: { ok: true, ts: '1700000002.000000' },
    },
    {
      to: 'C123',
      message: {
        kind: 'media',
        text: 'Files attached',
        attachments: [
          {
            filename: 'pic.png',
            caption: 'Nice pic',
            url: 'https://cdn.example/pic.png',
            contentType: 'image/png',
          },
          {
            filename: 'doc.pdf',
            caption: 'Report',
            url: 'https://cdn.example/doc.pdf',
            contentType: 'application/pdf',
          },
          {},
        ],
      },
      response: { ok: true, ts: '1700000003.500000' },
    },
  ]

  const capturedArgs = []
  let idx = 0
  const stubClient = {
    chat: {
      async postMessage(args) {
        capturedArgs.push(args)
        return outboundCases[idx++].response
      },
    },
  }
  const provider = createSlack({ botToken, signingSecret, webClient: stubClient })
  channelCore.setProvider('slack', provider)
  const bonded = channelCore.requireProviderByName('slack')

  const sendResults = []
  for (const c of outboundCases) {
    sendResults.push(await bonded.sendMessage(c.to, c.message))
  }

  // Real @slack/web-api WebClient error handling parity
  const makeRealErrorCase = async (responder) => {
    const wc = new WebClient(botToken, {
      slackApiUrl: 'https://slack.test/api/',
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      logLevel: LogLevel.ERROR,
      logger: {
        debug() {},
        info() {},
        warn() {},
        error() {},
        setLevel() {},
        getLevel: () => LogLevel.ERROR,
        setName() {},
      },
      fetch: responder,
    })
    const p = createSlack({ botToken, webClient: wc })
    return captureError(() => p.sendMessage('C1', { kind: 'text', text: 'hi' }))
  }

  const realErrors = {
    missingToken: await captureError(() =>
      createSlack({}).sendMessage('C1', { kind: 'text', text: 'hi' }),
    ),
    okFalse: await makeRealErrorCase(
      async () =>
        new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
    missingTs: await makeRealErrorCase(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
    http429: await makeRealErrorCase(
      async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } }),
    ),
    http500: await makeRealErrorCase(async () => new Response('boom', { status: 500 })),
    network: await makeRealErrorCase(async () => {
      throw new Error(`ECONNREFUSED ${botToken}`)
    }),
  }

  const nowSeconds = Math.floor(Date.now() / 1000)
  const signSlack = (secret, body, ts) =>
    `v0=${createHmac('sha256', secret).update(`v0:${ts}:`).update(body).digest('hex')}`
  const sigBody = '{"type":"event_callback","text":"🚀"}'

  const webhookCases = [
    {
      name: 'valid',
      headers: {
        'x-slack-signature': signSlack(signingSecret, sigBody, nowSeconds),
        'x-slack-request-timestamp': String(nowSeconds),
      },
      body: sigBody,
    },
    {
      name: 'upperHeaders',
      headers: {
        'X-Slack-Signature': signSlack(signingSecret, sigBody, nowSeconds - 100),
        'X-Slack-Request-Timestamp': String(nowSeconds - 100),
      },
      body: sigBody,
    },
    {
      name: 'expiredPast',
      headers: {
        'x-slack-signature': signSlack(signingSecret, sigBody, nowSeconds - 600),
        'x-slack-request-timestamp': String(nowSeconds - 600),
      },
      body: sigBody,
    },
    {
      name: 'expiredFuture',
      headers: {
        'x-slack-signature': signSlack(signingSecret, sigBody, nowSeconds + 600),
        'x-slack-request-timestamp': String(nowSeconds + 600),
      },
      body: sigBody,
    },
    {
      name: 'wrongSig',
      headers: {
        'x-slack-signature': 'v0=deadbeef',
        'x-slack-request-timestamp': String(nowSeconds),
      },
      body: sigBody,
    },
    {
      name: 'wrongSecret',
      headers: {
        'x-slack-signature': signSlack('other-secret', sigBody, nowSeconds),
        'x-slack-request-timestamp': String(nowSeconds),
      },
      body: sigBody,
    },
    { name: 'missingHeaders', headers: {}, body: sigBody },
    {
      name: 'nonNumericTs',
      headers: {
        'x-slack-signature': signSlack(signingSecret, sigBody, 'abc'),
        'x-slack-request-timestamp': 'abc',
      },
      body: sigBody,
    },
    {
      name: 'tooLongTs',
      headers: {
        'x-slack-signature': signSlack(signingSecret, sigBody, '123456789012345678901'),
        'x-slack-request-timestamp': '123456789012345678901',
      },
      body: sigBody,
    },
  ]
  const webhookResults = {}
  for (const c of webhookCases) {
    webhookResults[c.name] = bonded.verifyWebhookSignature(c.headers, c.body)
  }
  const tightTs = String(nowSeconds - 90)
  const tightCase = {
    headers: {
      'x-slack-signature': signSlack(signingSecret, sigBody, tightTs),
      'x-slack-request-timestamp': tightTs,
    },
    body: sigBody,
  }
  webhookResults.customTolerance = createSlack({
    signingSecret,
    signatureToleranceSeconds: 60,
  }).verifyWebhookSignature(tightCase.headers, tightCase.body)
  webhookResults.noSecret = createSlack({}).verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  const inboundPayloads = {
    messageEvent: {
      type: 'event_callback',
      event: {
        type: 'message',
        channel: 'C123',
        user: 'U456',
        text: 'hello world',
        ts: '1700000000.123456',
      },
    },
    appMentionThread: {
      type: 'event_callback',
      event: {
        type: 'app_mention',
        channel: 'C123',
        user: 'U999',
        text: '<@UBOT> help',
        thread_ts: '1699999000.000001',
        ts: '1700000000.000100',
      },
    },
    missingUser: {
      type: 'event_callback',
      event: { type: 'message', channel: 'C123', ts: '1700000000.000000' },
    },
    slashFormBody:
      'token=abc&team_id=T1&channel_id=C1&user_id=U2&command=%2Fhelp&text=topics+billing',
    slashPreParsed: { command: '/deploy', user_id: 'U7', text: 'staging', channel_id: 'C99' },
  }
  const inboundResults = {}
  for (const [k, p] of Object.entries(inboundPayloads)) {
    inboundResults[k] = bonded.parseInbound(p)
  }
  const inboundErrors = {
    nullPayload: captureSyncError(() => bonded.parseInbound(null)),
    numberPayload: captureSyncError(() => bonded.parseInbound(42)),
    unrecognised: captureSyncError(() => bonded.parseInbound({ unrelated: 'thing' })),
  }

  process.env.SLACK_SIGNING_SECRET = signingSecret
  const envVerify = createSlack().verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  return {
    name: bonded.name,
    features: bonded.listSupportedFeatures(),
    botToken,
    signingSecret,
    nowSeconds,
    outboundCases,
    capturedArgs,
    sendResults,
    realErrors,
    webhookCases,
    tightCase,
    webhookResults,
    inboundPayloads,
    inboundResults,
    inboundErrors,
    envVerify,
  }
}

async function runTelegram() {
  const botToken = '123456:TG_SECRET_TOKEN_XYZ'
  const webhookSecret = 'tg-secret-hdr-value'

  const outboundCases = [
    {
      to: '100',
      message: { kind: 'text', text: '<b>hello</b>' },
      response: { status: 200, body: { ok: true, result: { message_id: 42, date: 1700000000 } } },
    },
    {
      to: '100',
      message: {
        kind: 'media',
        text: 'photo caption',
        attachments: [{ url: 'https://example.com/x.png', contentType: 'image/png' }],
      },
      response: { status: 200, body: { ok: true, result: { message_id: 43, date: 1700000001 } } },
    },
    {
      to: '100',
      message: {
        kind: 'media',
        attachments: [
          { url: 'https://example.com/pic.JPG', filename: 'pic.JPG', caption: 'att cap' },
        ],
      },
      response: { status: 200, body: { ok: true, result: { message_id: 44 } } },
    },
    {
      to: '100',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://example.com/a.pdf', contentType: 'application/pdf' }],
      },
      response: { status: 200, body: { ok: true, result: { message_id: 45, date: 1700000002 } } },
    },
    {
      to: '100',
      message: {
        kind: 'rich',
        text: 'Choose',
        buttons: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
        thread_id: '7',
      },
      response: { status: 200, body: { ok: true, result: { message_id: 46, date: 1700000003 } } },
    },
    {
      to: '@public_chan',
      message: { kind: 'text', text: 'non-numeric thread', thread_id: 'topic-a' },
      response: { status: 200, body: { ok: true, result: { message_id: 47, date: 1700000004 } } },
    },
  ]

  const provider = createTelegram({
    botToken,
    webhookSecret,
    apiBaseUrl: 'https://tg.test/',
  })
  channelCore.setProvider('telegram', provider)
  const bonded = channelCore.requireProviderByName('telegram')

  const { result: sendResults, calls: sendCalls } = await withMockFetch(
    outboundCases.map((c) => c.response),
    async () => {
      const out = []
      for (const c of outboundCases) {
        out.push(await bonded.sendMessage(c.to, c.message))
      }
      return out
    },
  )

  const mdProvider = createTelegram({
    botToken,
    defaultParseMode: 'MarkdownV2',
    apiBaseUrl: 'https://tg.test',
  })
  const { calls: mdCalls } = await withMockFetch(
    [{ status: 200, body: { ok: true, result: { message_id: 48, date: 1700000005 } } }],
    async () => {
      await mdProvider.sendMessage('100', { kind: 'text', text: '*bold*' })
    },
  )

  const errorResponders = [
    { status: 400, body: { ok: false, description: `Bad bot ${botToken}` } },
    { status: 200, body: { ok: false, description: 'chat not found' } },
    { status: 200, raw: '<<<bad' },
    { status: 200, body: [1] },
    { throw: `ENOTFOUND /bot${botToken}/sendMessage` },
  ]
  const { result: httpErrors } = await withMockFetch(errorResponders, async () => {
    const out = []
    for (let i = 0; i < errorResponders.length; i++) {
      out.push(await captureError(() => bonded.sendMessage('100', { kind: 'text', text: 'x' })))
    }
    return out
  })

  const validationErrors = {
    missingToken: await captureError(() =>
      createTelegram({}).sendMessage('100', { kind: 'text', text: 'x' }),
    ),
  }

  const webhookCases = [
    { name: 'valid', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, body: '{}' },
    {
      name: 'upperHeader',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': webhookSecret },
      body: '{}',
    },
    { name: 'wrongSecret', headers: { 'x-telegram-bot-api-secret-token': 'wrong' }, body: '{}' },
    { name: 'missingHeader', headers: {}, body: '{}' },
  ]
  const webhookResults = {}
  for (const c of webhookCases) {
    webhookResults[c.name] = bonded.verifyWebhookSignature(c.headers, c.body)
  }
  webhookResults.noSecret = createTelegram({ botToken }).verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  const inboundPayloads = {
    message: {
      update_id: 1,
      message: {
        message_id: 5,
        date: 1700000000,
        from: { id: 99, is_bot: false },
        chat: { id: 99, type: 'private' },
        text: 'hello',
      },
    },
    editedMessage: {
      update_id: 2,
      edited_message: {
        message_id: 5,
        date: 1700000001,
        from: { id: 99 },
        chat: { id: 99 },
        text: 'edited',
      },
    },
    channelPostFallbackChat: {
      update_id: 3,
      channel_post: {
        message_id: 6,
        date: 1700000002,
        chat: { id: -100123, type: 'channel' },
        text: 'announcement',
      },
    },
    editedChannelPost: {
      update_id: 4,
      edited_channel_post: {
        message_id: 6,
        date: 1700000003,
        chat: { id: -100123, type: 'channel' },
        text: 'edited post',
      },
    },
    photoMessage: {
      update_id: 5,
      message: {
        message_id: 7,
        date: 1700000004,
        from: { id: 99 },
        chat: { id: 99 },
        caption: 'look',
        photo: [
          { file_id: 'small', file_unique_id: 'u-small', width: 90 },
          { file_id: 'large', file_unique_id: 'u-large', width: 1280 },
        ],
      },
    },
    documentTopic: {
      update_id: 6,
      message: {
        message_id: 8,
        date: 1700000005,
        from: { id: 1 },
        chat: { id: -100, type: 'supergroup' },
        message_thread_id: 11,
        document: { file_id: 'd1', file_name: 'report.pdf', mime_type: 'application/pdf' },
      },
    },
    callbackQuery: {
      update_id: 7,
      callback_query: {
        id: 'cb1',
        from: { id: 42 },
        data: 'yes',
        message: { message_id: 1, chat: { id: -100 }, message_thread_id: 7 },
      },
    },
    inlineQuery: {
      update_id: 8,
      inline_query: { id: 'iq1', from: { id: 7 }, query: 'cats' },
    },
  }
  const inboundResults = {}
  for (const [k, p] of Object.entries(inboundPayloads)) {
    inboundResults[k] = bonded.parseInbound(p)
  }
  const inboundErrors = {
    nullPayload: captureSyncError(() => bonded.parseInbound(null)),
    stringPayload: captureSyncError(() => bonded.parseInbound('hi')),
    arrayPayload: captureSyncError(() => bonded.parseInbound([])),
    unsupportedVariant: captureSyncError(() => bonded.parseInbound({ update_id: 1 })),
    missingSenderId: captureSyncError(() =>
      bonded.parseInbound({ message: { chat: {}, text: 'hello' } }),
    ),
  }

  process.env.CHANNEL_TELEGRAM_BOT_TOKEN = '999:ENV_TG_TOK'
  process.env.CHANNEL_TELEGRAM_WEBHOOK_SECRET = webhookSecret
  const envProvider = createTelegram({ apiBaseUrl: 'https://tg.test' })
  const { calls: envCalls } = await withMockFetch(
    [{ status: 200, body: { ok: true, result: { message_id: 9 } } }],
    async () => {
      await envProvider.sendMessage('100', { kind: 'text', text: 'env' })
    },
  )
  const envVerify = envProvider.verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  return {
    name: bonded.name,
    features: bonded.listSupportedFeatures(),
    botToken,
    webhookSecret,
    outboundCases,
    sendCalls,
    sendResults,
    mdBody: JSON.parse(mdCalls[0].body),
    httpErrors,
    validationErrors,
    webhookCases,
    webhookResults,
    inboundPayloads,
    inboundResults,
    inboundErrors,
    envUrl: envCalls[0].url,
    envVerify,
  }
}

async function runWhatsApp() {
  const accessToken = 'EAA_WHATSAPP_SECRET_TOK'
  const phoneNumberId = '1234567890'
  const appSecret = 'wa-meta-app-secret'

  const signHub = (secret, body) =>
    `sha256=${createHmac('sha256', secret).update(Buffer.from(body, 'utf8')).digest('hex')}`

  const outboundCases = [
    {
      to: '15551234567',
      message: { kind: 'text', text: 'hello whatsapp' },
      response: {
        status: 200,
        body: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.1' }] },
      },
    },
    {
      to: '15551234567',
      message: {
        kind: 'rich',
        text: 'Pick one',
        buttons: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
          { label: 'C', value: 'c' },
          { label: 'D', value: 'd' },
        ],
      },
      response: { status: 200, body: { messages: [{ id: 'wamid.2' }] } },
    },
    {
      to: '15551234567',
      message: {
        kind: 'rich',
        text: 'unused',
        payload: {
          template: {
            name: 'order_confirmation',
            language: 'en_US',
            bodyParameters: ['Ada', '#A123'],
          },
        },
      },
      response: { status: 200, body: { messages: [{ id: 'wamid.3' }] } },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        text: 'photo cap',
        attachments: [{ url: 'https://example.com/x.png', contentType: 'image/png' }],
      },
      response: { status: 200, body: { messages: [{ id: 'wamid.4' }] } },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        text: 'ignored sticker cap',
        attachments: [{ url: 'https://example.com/x.webp', contentType: 'image/webp' }],
      },
      response: { status: 200, body: { messages: [{ id: 'wamid.5' }] } },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        text: 'ignored audio cap',
        attachments: [{ url: 'https://example.com/a.mp3', filename: 'a.mp3' }],
      },
      response: { status: 200, body: { messages: [{ id: 'wamid.6' }] } },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        attachments: [
          {
            url: 'https://example.com/x.pdf',
            contentType: 'application/pdf',
            filename: 'invoice.pdf',
          },
        ],
      },
      response: { status: 200, body: { messages: [{ id: 'wamid.7' }] } },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        text: 'fallback text',
        attachments: [{ contentType: 'image/png' }],
      },
      response: { status: 200, body: { messages: [{ id: 'wamid.8' }] } },
    },
  ]

  const provider = createWhatsApp({
    accessToken,
    phoneNumberId,
    appSecret,
    apiBaseUrl: 'https://wa.test/',
    apiVersion: 'v23.0',
  })
  channelCore.setProvider('whatsapp', provider)
  const bonded = channelCore.requireProviderByName('whatsapp')

  const { result: sendResults, calls: sendCalls } = await withMockFetch(
    outboundCases.map((c) => c.response),
    async () => {
      const out = []
      for (const c of outboundCases) {
        out.push(await bonded.sendMessage(c.to, c.message))
      }
      return out
    },
  )

  const errorResponders = [
    { status: 401, body: { error: { message: `Bad token ${accessToken}`, code: 401 } } },
    { status: 200, body: { messaging_product: 'whatsapp', messages: [] } },
    { status: 200, raw: 'not-json' },
    { status: 200, body: 123 },
    { throw: `fetch failed reaching graph.facebook.com (token=${accessToken})` },
  ]
  const { result: httpErrors } = await withMockFetch(errorResponders, async () => {
    const out = []
    for (let i = 0; i < errorResponders.length; i++) {
      out.push(
        await captureError(() => bonded.sendMessage('15551234567', { kind: 'text', text: 'x' })),
      )
    }
    return out
  })

  const validationErrors = {
    missingToken: await captureError(() =>
      createWhatsApp({ phoneNumberId }).sendMessage('15551234567', { kind: 'text', text: 'x' }),
    ),
    missingPhoneId: await captureError(() =>
      createWhatsApp({ accessToken }).sendMessage('15551234567', { kind: 'text', text: 'x' }),
    ),
  }

  const body = '{"entry":[{"text":"🚀"}]}'
  const validSig = signHub(appSecret, body)
  const upperSig = `  sha256=${validSig.slice(7).toUpperCase()}  `
  const webhookCases = [
    { name: 'valid', headers: { 'x-hub-signature-256': validSig }, body },
    { name: 'upperHeaderAndHex', headers: { 'X-Hub-Signature-256': upperSig }, body },
    { name: 'wrongSecret', headers: { 'x-hub-signature-256': signHub('other', body) }, body },
    { name: 'missingHeader', headers: {}, body },
    { name: 'missingPrefix', headers: { 'x-hub-signature-256': validSig.slice(7) }, body },
  ]
  const webhookResults = {}
  for (const c of webhookCases) {
    webhookResults[c.name] = bonded.verifyWebhookSignature(c.headers, c.body)
  }
  webhookResults.noSecret = createWhatsApp({ accessToken, phoneNumberId }).verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  const envWrap = (msg) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberId },
              messages: [msg],
            },
          },
        ],
      },
    ],
  })

  const inboundPayloads = {
    text: envWrap({
      id: 'w1',
      from: '15551234567',
      timestamp: '1700000000',
      type: 'text',
      text: { body: 'hello' },
    }),
    image: envWrap({
      id: 'w2',
      from: '15551234567',
      timestamp: '1700000001',
      type: 'image',
      image: { id: 'm1', mime_type: 'image/jpeg', caption: 'look' },
    }),
    document: envWrap({
      id: 'w3',
      from: '15551234567',
      timestamp: '1700000002',
      type: 'document',
      document: { id: 'm2', filename: 'report.pdf', mime_type: 'application/pdf' },
    }),
    audio: envWrap({
      id: 'w4',
      from: '15551234567',
      timestamp: '1700000003',
      type: 'audio',
      audio: { id: 'a1', mime_type: 'audio/ogg' },
    }),
    sticker: envWrap({
      id: 'w5',
      from: '15551234567',
      timestamp: '1700000004',
      type: 'sticker',
      sticker: { id: 's1', mime_type: 'image/webp' },
    }),
    location: envWrap({
      id: 'w6',
      from: '15551234567',
      timestamp: '1700000005',
      type: 'location',
      location: { latitude: 37.7, longitude: -122.4, name: 'SF', address: '1 Market St' },
    }),
    button: envWrap({
      id: 'w7',
      from: '15551234567',
      timestamp: '1700000006',
      type: 'button',
      button: { payload: 'YES_PAYLOAD', text: 'Yes' },
    }),
    interactiveButton: envWrap({
      id: 'w8',
      from: '15551234567',
      timestamp: '1700000007',
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'yes_id', title: 'Yes' } },
    }),
    interactiveList: envWrap({
      id: 'w9',
      from: '15551234567',
      timestamp: '1700000008',
      type: 'interactive',
      interactive: { type: 'list_reply', list_reply: { title: 'Row Title' } },
    }),
    unknownType: envWrap({
      id: 'w10',
      from: '15551234567',
      timestamp: '1700000009',
      type: 'reaction',
    }),
    statusUpdate: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '+15550001111' },
                statuses: [{ id: 'wamid.X', status: 'delivered' }],
              },
            },
          ],
        },
      ],
    },
  }
  const inboundResults = {}
  for (const [k, p] of Object.entries(inboundPayloads)) {
    inboundResults[k] = bonded.parseInbound(p)
  }
  const inboundErrors = {
    nullPayload: captureSyncError(() => bonded.parseInbound(null)),
    stringPayload: captureSyncError(() => bonded.parseInbound('hi')),
    arrayPayload: captureSyncError(() => bonded.parseInbound([])),
    unsupported: captureSyncError(() =>
      bonded.parseInbound({ object: 'whatsapp_business_account' }),
    ),
  }

  process.env.CHANNEL_WHATSAPP_ACCESS_TOKEN = 'EAA_WA_ENV'
  process.env.CHANNEL_WHATSAPP_PHONE_NUMBER_ID = '99999'
  process.env.CHANNEL_WHATSAPP_APP_SECRET = appSecret
  const envProvider = createWhatsApp({ apiBaseUrl: 'https://wa.test' })
  const { calls: envCalls } = await withMockFetch(
    [{ status: 200, body: { messages: [{ id: 'wamid.env' }] } }],
    async () => {
      await envProvider.sendMessage('15551234567', { kind: 'text', text: 'env' })
    },
  )
  const envVerify = envProvider.verifyWebhookSignature(
    webhookCases[0].headers,
    webhookCases[0].body,
  )

  return {
    name: bonded.name,
    features: bonded.listSupportedFeatures(),
    accessToken,
    phoneNumberId,
    appSecret,
    outboundCases,
    sendCalls,
    sendResults,
    httpErrors,
    validationErrors,
    webhookCases,
    webhookResults,
    inboundPayloads,
    inboundResults,
    inboundErrors,
    envUrl: envCalls[0].url,
    envAuth: envCalls[0].headers.Authorization,
    envVerify,
  }
}

const runners = {
  discord: runDiscord,
  messenger: runMessenger,
  slack: runSlack,
  telegram: runTelegram,
  whatsapp: runWhatsApp,
}

if (!target || !(target in runners)) {
  throw new Error(`Unknown channel provider target: ${String(target)}`)
}

const output = await runners[target]()
process.stdout.write(JSON.stringify(output))
