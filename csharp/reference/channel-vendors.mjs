import { text as readStdin } from 'node:stream/consumers'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import * as discord from '@molecule/api-channel-discord'
import * as messenger from '@molecule/api-channel-messenger'
import * as slack from '@molecule/api-channel-slack'
import * as telegram from '@molecule/api-channel-telegram'
import * as whatsapp from '@molecule/api-channel-whatsapp'

const input = JSON.parse(await readStdin(process.stdin))
const { baseUrl, nowSeconds } = input

const { WebClient } = createRequire(import.meta.resolve('@molecule/api-channel-slack'))(
  '@slack/web-api',
)

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function captureSync(fn) {
  try {
    return { value: fn() }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function hmac256(secret, body) {
  return crypto.createHmac('sha256', secret).update(body).digest('hex')
}

// ---------- 1. Discord ----------
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const spkiDer = publicKey.export({ format: 'der', type: 'spki' })
const discordPubHex = spkiDer.subarray(spkiDer.length - 32).toString('hex')
const discordTs = '1750000123'
const discordBody = '{"type":2,"data":{"name":"ping"}}'
const discordSigHex = crypto
  .sign(null, Buffer.from(discordTs + discordBody, 'utf8'), privateKey)
  .toString('hex')

const discordProvider = discord.createProvider({
  botToken: 'discord-bot-secret',
  publicKey: discordPubHex,
  apiBaseUrl: `${baseUrl}/discord`,
})
const discordNoToken = discord.createProvider({
  botToken: '',
  publicKey: '',
  apiBaseUrl: `${baseUrl}/discord`,
})
const discordBadKey = discord.createProvider({
  botToken: 'x',
  publicKey: 'ff'.repeat(32),
  apiBaseUrl: `${baseUrl}/discord`,
})

const discordSigCases = [
  {
    name: 'valid',
    provider: 'main',
    headers: { 'x-signature-ed25519': discordSigHex, 'x-signature-timestamp': discordTs },
    body: discordBody,
  },
  {
    name: 'validUpper',
    provider: 'main',
    headers: {
      'X-Signature-Ed25519': `  ${discordSigHex.toUpperCase()}  `,
      'X-Signature-Timestamp': discordTs,
    },
    body: discordBody,
  },
  {
    name: 'tamperedBody',
    provider: 'main',
    headers: { 'x-signature-ed25519': discordSigHex, 'x-signature-timestamp': discordTs },
    body: '{"type":2,"data":{"name":"pong"}}',
  },
  {
    name: 'wrongTimestamp',
    provider: 'main',
    headers: { 'x-signature-ed25519': discordSigHex, 'x-signature-timestamp': '1750000124' },
    body: discordBody,
  },
  {
    name: 'shortSig',
    provider: 'main',
    headers: { 'x-signature-ed25519': 'abcd', 'x-signature-timestamp': discordTs },
    body: discordBody,
  },
  {
    name: 'missingHeaders',
    provider: 'main',
    headers: {},
    body: discordBody,
  },
  {
    name: 'unsetKey',
    provider: 'noToken',
    headers: { 'x-signature-ed25519': discordSigHex, 'x-signature-timestamp': discordTs },
    body: discordBody,
  },
  {
    name: 'nonCurveKey',
    provider: 'badKey',
    headers: { 'x-signature-ed25519': discordSigHex, 'x-signature-timestamp': discordTs },
    body: discordBody,
  },
]

const discordResult = {
  name: discordProvider.name,
  features: discordProvider.listSupportedFeatures(),
  publicKeyHex: discordPubHex,
  sigHex: discordSigHex,
  sigTimestamp: discordTs,
  sigBody: discordBody,
  sends: [
    await capture(() => discordProvider.sendMessage('', { kind: 'text', text: 'hi' })),
    await capture(() => discordNoToken.sendMessage('chan-1', { kind: 'text', text: 'hi' })),
    await capture(() =>
      discordProvider.sendMessage('chan-1', {
        kind: 'text',
        text: 'Hello Discord',
        thread_id: 'thr-9',
      }),
    ),
    await capture(() =>
      discordProvider.sendMessage('chan/2', {
        kind: 'rich',
        text: 'Pick one',
        buttons: [
          { label: 'Approve', value: 'approve_1' },
          { label: 'Reject', value: 'reject_1' },
        ],
        attachments: [
          { url: 'https://cdn.example.test/a.png', contentType: 'image/png', caption: 'Preview' },
          { url: 'https://cdn.example.test/doc.pdf', contentType: 'application/pdf' },
          { filename: 'no-url.txt' },
        ],
      }),
    ),
    await capture(() => discordProvider.sendMessage('err-403', { kind: 'text', text: 'x' })),
    await capture(() => discordProvider.sendMessage('err-302', { kind: 'text', text: 'x' })),
    await capture(() => discordProvider.sendMessage('err-badjson', { kind: 'text', text: 'x' })),
    await capture(() => discordProvider.sendMessage('err-array', { kind: 'text', text: 'x' })),
  ],
  verify: discordSigCases.map((c) => {
    const p =
      c.provider === 'main'
        ? discordProvider
        : c.provider === 'noToken'
          ? discordNoToken
          : discordBadKey
    return { name: c.name, ok: p.verifyWebhookSignature(c.headers, c.body) }
  }),
  inbound: [
    captureSync(() =>
      discordProvider.parseInbound({
        type: 2,
        channel: { id: 'c-10' },
        member: { user: { id: 'u-10' } },
        data: { name: 'deploy' },
      }),
    ),
    captureSync(() =>
      discordProvider.parseInbound({
        type: 3,
        channel_id: 'c-20',
        user: { id: 'u-20' },
        data: { custom_id: 'approve_1' },
      }),
    ),
    captureSync(() =>
      discordProvider.parseInbound({
        type: 99,
        channel_id: 'c-30',
        author: { id: 'u-30' },
        content: 'Relay text',
        message: {
          attachments: [
            {
              filename: 'img.png',
              content_type: 'image/png',
              url: 'https://cdn.example.test/img.png',
            },
          ],
        },
      }),
    ),
    captureSync(() => discordProvider.parseInbound('not-an-object')),
  ],
  secrets: discord.channelDiscordSecretDefinitions,
}

// ---------- 2. Messenger ----------
const messengerSecret = 'meta-app-secret'
const messengerProvider = messenger.createProvider({
  pageAccessToken: 'EAA-messenger-secret-token',
  appSecret: messengerSecret,
  apiBaseUrl: `${baseUrl}/messenger/`,
  apiVersion: 'v22.0',
  defaultMessagingType: 'UPDATE',
})
const messengerNoConfig = messenger.createProvider({
  pageAccessToken: '',
  appSecret: '',
  apiBaseUrl: `${baseUrl}/messenger`,
})
const messengerRawBody = '{"object":"page","entry":[]}'
const messengerSig = `sha256=${hmac256(messengerSecret, messengerRawBody)}`

const messengerResult = {
  name: messengerProvider.name,
  features: messengerProvider.listSupportedFeatures(),
  sends: [
    await capture(() => messengerProvider.sendMessage('', { kind: 'text', text: 'hi' })),
    await capture(() => messengerNoConfig.sendMessage('psid-1', { kind: 'text', text: 'hi' })),
    await capture(() =>
      messengerProvider.sendMessage('psid-text', { kind: 'text', text: 'Hello Messenger' }),
    ),
    await capture(() =>
      messengerProvider.sendMessage('psid-buttons', {
        kind: 'rich',
        text: 'Choose',
        buttons: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
      }),
    ),
    await capture(() =>
      messengerProvider.sendMessage('psid-quick', {
        kind: 'rich',
        text: 'Four choices',
        buttons: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
          { label: 'C', value: 'c' },
          { label: 'D', value: 'd' },
        ],
      }),
    ),
    await capture(() =>
      messengerProvider.sendMessage('psid-media-img', {
        kind: 'media',
        attachments: [{ url: 'https://cdn.example.test/p.jpg', contentType: 'image/jpeg' }],
      }),
    ),
    await capture(() =>
      messengerProvider.sendMessage('psid-media-vid', {
        kind: 'media',
        attachments: [{ url: 'https://cdn.example.test/v.mp4', filename: 'clip.mp4' }],
      }),
    ),
    await capture(() =>
      messengerProvider.sendMessage('psid-media-file', {
        kind: 'media',
        attachments: [{ filename: 'raw.bin' }],
      }),
    ),
    await capture(() => messengerProvider.sendMessage('err-400', { kind: 'text', text: 'x' })),
    await capture(() => messengerProvider.sendMessage('err-envelope', { kind: 'text', text: 'x' })),
    await capture(() => messengerProvider.sendMessage('err-badjson', { kind: 'text', text: 'x' })),
    await capture(() => messengerProvider.sendMessage('err-array', { kind: 'text', text: 'x' })),
  ],
  verify: [
    messengerProvider.verifyWebhookSignature(
      { 'x-hub-signature-256': messengerSig },
      messengerRawBody,
    ),
    messengerProvider.verifyWebhookSignature(
      {
        'X-Hub-Signature-256': `  sha256=${hmac256(messengerSecret, messengerRawBody).toUpperCase()}  `,
      },
      messengerRawBody,
    ),
    messengerProvider.verifyWebhookSignature(
      { 'x-hub-signature-256': 'sha1=deadbeef' },
      messengerRawBody,
    ),
    messengerProvider.verifyWebhookSignature(
      { 'x-hub-signature-256': messengerSig },
      '{"tampered":true}',
    ),
    messengerNoConfig.verifyWebhookSignature(
      { 'x-hub-signature-256': messengerSig },
      messengerRawBody,
    ),
  ],
  inbound: [
    captureSync(() =>
      messengerProvider.parseInbound({
        object: 'page',
        entry: [
          {
            messaging: [
              {
                sender: { id: 'psid-99' },
                timestamp: 1750000000123,
                message: {
                  mid: 'm-1',
                  text: 'Hi there',
                  attachments: [
                    { type: 'image', payload: { url: 'https://cdn.example.test/1.png' } },
                    { type: 'file', payload: { url: 'https://cdn.example.test/2.pdf' } },
                    { type: 'location', payload: {} },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      messengerProvider.parseInbound({
        entry: [
          {
            messaging: [
              {
                sender: { id: 'psid-99' },
                timestamp: 1750000000123,
                message: { text: 'Btn Label', quick_reply: { payload: 'QR_VAL' } },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      messengerProvider.parseInbound({
        entry: [
          {
            messaging: [
              {
                sender: { id: 'psid-88' },
                timestamp: 1750000000123,
                postback: { payload: 'PB_VAL', title: 'Tap' },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      messengerProvider.parseInbound({
        entry: [
          {
            messaging: [
              {
                sender: { id: 'psid-88' },
                timestamp: 1750000000123,
                postback: { title: 'Title Only' },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      messengerProvider.parseInbound({
        entry: [
          {
            messaging: [
              {
                sender: { id: 'psid-77' },
                timestamp: 1750000000123,
                delivery: { mids: ['m-1'], watermark: 1750000000123 },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() => messengerProvider.parseInbound(null)),
    captureSync(() => messengerProvider.parseInbound({ entry: [] })),
    captureSync(() =>
      messengerProvider.parseInbound({ entry: [{ messaging: [{ sender: { id: 'x' } }] }] }),
    ),
  ],
  secrets: messenger.channelMessengerSecretDefinitions,
}

// ---------- 3. Slack ----------
const slackSecret = 'slack-signing-secret'
const slackToken = ['xoxb', 'test', 'slack', 'token'].join('-')
const silentSlackLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  setLevel() {},
  getLevel() {
    return 'error'
  },
  setName() {},
}
const slackWebClient = new WebClient(slackToken, {
  slackApiUrl: `${baseUrl}/slack/`,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
  logger: silentSlackLogger,
})
const slackProvider = slack.createProvider({
  botToken: slackToken,
  signingSecret: slackSecret,
  webClient: slackWebClient,
})
const slackNoConfig = slack.createProvider({
  botToken: '',
  signingSecret: '',
})
const slackBody = '{"type":"event_callback"}'
const slackTsValid = String(nowSeconds)
const slackSigValid = `v0=${hmac256(slackSecret, `v0:${slackTsValid}:${slackBody}`)}`
const slackTsOld = String(nowSeconds - 400)
const slackSigOld = `v0=${hmac256(slackSecret, `v0:${slackTsOld}:${slackBody}`)}`

const slackResult = {
  name: slackProvider.name,
  features: slackProvider.listSupportedFeatures(),
  sends: [
    await capture(() => slackNoConfig.sendMessage('C1', { kind: 'text', text: 'hi' })),
    await capture(() =>
      slackProvider.sendMessage('C-ok', {
        kind: 'text',
        text: 'Hello Slack & café',
        thread_id: '1700000000.000100',
      }),
    ),
    await capture(() =>
      slackProvider.sendMessage('C-rich', {
        kind: 'rich',
        text: 'Review PR',
        buttons: [
          { label: 'Approve', value: 'yes' },
          { label: 'Changes', value: 'no' },
        ],
        attachments: [
          {
            filename: 'shot.png',
            caption: 'Build screenshot',
            url: 'https://cdn.example.test/shot.png',
            contentType: 'image/png',
          },
          {
            filename: 'report.pdf',
            url: 'https://cdn.example.test/report.pdf',
            contentType: 'application/pdf',
          },
        ],
      }),
    ),
    await capture(() => slackProvider.sendMessage('C-notok', { kind: 'text', text: 'x' })),
    await capture(() => slackProvider.sendMessage('C-nots', { kind: 'text', text: 'x' })),
    await capture(() => slackProvider.sendMessage('C-429', { kind: 'text', text: 'x' })),
    await capture(() => slackProvider.sendMessage('C-500', { kind: 'text', text: 'x' })),
  ],
  verify: [
    slackProvider.verifyWebhookSignature(
      { 'x-slack-signature': slackSigValid, 'x-slack-request-timestamp': slackTsValid },
      slackBody,
    ),
    slackProvider.verifyWebhookSignature(
      { 'X-Slack-Signature': slackSigValid, 'X-Slack-Request-Timestamp': slackTsValid },
      slackBody,
    ),
    slackProvider.verifyWebhookSignature(
      { 'x-slack-signature': slackSigOld, 'x-slack-request-timestamp': slackTsOld },
      slackBody,
    ),
    slackProvider.verifyWebhookSignature(
      { 'x-slack-signature': slackSigValid, 'x-slack-request-timestamp': 'not-a-number' },
      slackBody,
    ),
    slackProvider.verifyWebhookSignature(
      { 'x-slack-signature': 'v0=bad', 'x-slack-request-timestamp': slackTsValid },
      slackBody,
    ),
    slackNoConfig.verifyWebhookSignature(
      { 'x-slack-signature': slackSigValid, 'x-slack-request-timestamp': slackTsValid },
      slackBody,
    ),
  ],
  inbound: [
    captureSync(() => slackProvider.parseInbound('command=%2Fdeploy&user_id=U123&text=prod+now')),
    captureSync(() =>
      slackProvider.parseInbound({ command: '/status', user_id: 'U456', text: 'all' }),
    ),
    captureSync(() =>
      slackProvider.parseInbound({
        type: 'event_callback',
        event: {
          type: 'message',
          user: 'U789',
          channel: 'C111',
          text: 'Hello team',
          thread_ts: '1700000001.000200',
          ts: '1700000002.500000',
        },
      }),
    ),
    captureSync(() => slackProvider.parseInbound(123)),
    captureSync(() => slackProvider.parseInbound({ type: 'url_verification' })),
  ],
  secrets: slack.channelSlackSecretDefinitions,
}

// ---------- 4. Telegram ----------
const telegramToken = '123456:ABC-secret-token'
const telegramWebhookSecret = 'tg-hook-secret'
const telegramProvider = telegram.createProvider({
  botToken: telegramToken,
  webhookSecret: telegramWebhookSecret,
  defaultParseMode: 'MarkdownV2',
  apiBaseUrl: `${baseUrl}/telegram/`,
})
const telegramNoConfig = telegram.createProvider({
  botToken: '',
  webhookSecret: '',
  apiBaseUrl: `${baseUrl}/telegram`,
})

const telegramResult = {
  name: telegramProvider.name,
  features: telegramProvider.listSupportedFeatures(),
  sends: [
    await capture(() => telegramNoConfig.sendMessage('999', { kind: 'text', text: 'hi' })),
    await capture(() =>
      telegramProvider.sendMessage('1001', {
        kind: 'text',
        text: 'Hello Telegram',
        thread_id: '77',
      }),
    ),
    await capture(() =>
      telegramProvider.sendMessage('1002', {
        kind: 'rich',
        text: 'Pick',
        thread_id: 'topic-a',
        buttons: [
          { label: 'Go', value: 'go_1' },
          { label: 'Stop', value: 'stop_1' },
        ],
      }),
    ),
    await capture(() =>
      telegramProvider.sendMessage('1003', {
        kind: 'media',
        text: 'Photo caption',
        attachments: [{ url: 'https://cdn.example.test/pic.png', contentType: 'image/png' }],
      }),
    ),
    await capture(() =>
      telegramProvider.sendMessage('1004', {
        kind: 'media',
        attachments: [
          { url: 'https://cdn.example.test/anim.webp', filename: 'anim.webp', caption: 'Att cap' },
        ],
      }),
    ),
    await capture(() =>
      telegramProvider.sendMessage('1005', {
        kind: 'media',
        attachments: [
          { url: 'https://cdn.example.test/spec.pdf', filename: 'spec.pdf', caption: 'Spec' },
        ],
      }),
    ),
    await capture(() => telegramProvider.sendMessage('err-401', { kind: 'text', text: 'x' })),
    await capture(() => telegramProvider.sendMessage('err-notok', { kind: 'text', text: 'x' })),
    await capture(() => telegramProvider.sendMessage('err-badjson', { kind: 'text', text: 'x' })),
    await capture(() => telegramProvider.sendMessage('err-array', { kind: 'text', text: 'x' })),
  ],
  verify: [
    telegramProvider.verifyWebhookSignature(
      { 'x-telegram-bot-api-secret-token': telegramWebhookSecret },
      '{}',
    ),
    telegramProvider.verifyWebhookSignature(
      { 'X-Telegram-Bot-Api-Secret-Token': telegramWebhookSecret },
      '{}',
    ),
    telegramProvider.verifyWebhookSignature({ 'x-telegram-bot-api-secret-token': 'wrong' }, '{}'),
    telegramProvider.verifyWebhookSignature({}, '{}'),
    telegramNoConfig.verifyWebhookSignature(
      { 'x-telegram-bot-api-secret-token': telegramWebhookSecret },
      '{}',
    ),
  ],
  inbound: [
    captureSync(() =>
      telegramProvider.parseInbound({
        update_id: 1,
        message: {
          message_id: 10,
          date: 1750000100,
          from: { id: 42 },
          chat: { id: 100 },
          caption: 'My files',
          message_thread_id: 77,
          photo: [
            { file_id: 'small', file_unique_id: 'u_small' },
            { file_id: 'big', file_unique_id: 'u_big' },
          ],
          document: { file_id: 'doc1', file_name: 'a.pdf', mime_type: 'application/pdf' },
        },
      }),
    ),
    captureSync(() =>
      telegramProvider.parseInbound({
        update_id: 2,
        channel_post: {
          message_id: 11,
          date: 1750000200,
          chat: { id: -100123 },
          text: 'Channel broadcast',
        },
      }),
    ),
    captureSync(() =>
      telegramProvider.parseInbound({
        update_id: 3,
        callback_query: {
          id: 'cb-1',
          from: { id: 55 },
          data: 'go_1',
          message: { message_id: 10, chat: { id: 100 }, message_thread_id: 88 },
        },
      }),
    ),
    captureSync(() =>
      telegramProvider.parseInbound({
        update_id: 4,
        inline_query: { id: 'iq-1', from: { id: 66 }, query: 'search term' },
      }),
    ),
    captureSync(() => telegramProvider.parseInbound({ update_id: 5, message: { message_id: 12 } })),
    captureSync(() => telegramProvider.parseInbound('bad')),
    captureSync(() => telegramProvider.parseInbound({ update_id: 6 })),
  ],
  secrets: telegram.channelTelegramSecretDefinitions,
}

// ---------- 5. WhatsApp ----------
const waSecret = 'wa-meta-app-secret'
const waProvider = whatsapp.createProvider({
  accessToken: 'EAA-wa-secret-token',
  phoneNumberId: '1234567890',
  appSecret: waSecret,
  apiBaseUrl: `${baseUrl}/whatsapp/`,
  apiVersion: 'v22.0',
})
const waNoToken = whatsapp.createProvider({
  accessToken: '',
  phoneNumberId: '1234567890',
  appSecret: '',
  apiBaseUrl: `${baseUrl}/whatsapp`,
})
const waNoPhone = whatsapp.createProvider({
  accessToken: 'EAA-tok',
  phoneNumberId: '',
  apiBaseUrl: `${baseUrl}/whatsapp`,
})
const waRawBody = '{"object":"whatsapp_business_account"}'
const waSig = `sha256=${hmac256(waSecret, waRawBody)}`

const whatsappResult = {
  name: waProvider.name,
  features: waProvider.listSupportedFeatures(),
  sends: [
    await capture(() => waNoToken.sendMessage('+15550001', { kind: 'text', text: 'hi' })),
    await capture(() => waNoPhone.sendMessage('+15550001', { kind: 'text', text: 'hi' })),
    await capture(() => waProvider.sendMessage('+15550001', { kind: 'text', text: 'Hello WA' })),
    await capture(() =>
      waProvider.sendMessage('+15550002', {
        kind: 'rich',
        text: 'Pick up to 3',
        buttons: [
          { label: 'One', value: 'b1' },
          { label: 'Two', value: 'b2' },
          { label: 'Three', value: 'b3' },
          { label: 'FourDropped', value: 'b4' },
        ],
      }),
    ),
    await capture(() =>
      waProvider.sendMessage('+15550003', {
        kind: 'rich',
        payload: {
          template: {
            name: 'order_confirmed',
            language: 'en_US',
            bodyParameters: ['Alice', '#42'],
          },
        },
      }),
    ),
    await capture(() =>
      waProvider.sendMessage('+15550004', {
        kind: 'media',
        text: 'Fallback caption',
        attachments: [{ url: 'https://cdn.example.test/p.jpg', contentType: 'image/jpeg' }],
      }),
    ),
    await capture(() =>
      waProvider.sendMessage('+15550005', {
        kind: 'media',
        text: 'Ignored on sticker',
        attachments: [{ url: 'https://cdn.example.test/s.webp', contentType: 'image/webp' }],
      }),
    ),
    await capture(() =>
      waProvider.sendMessage('+15550006', {
        kind: 'media',
        attachments: [
          {
            url: 'https://cdn.example.test/invoice.pdf',
            filename: 'invoice.pdf',
            caption: 'Your invoice',
          },
        ],
      }),
    ),
    await capture(() =>
      waProvider.sendMessage('+15550007', {
        kind: 'media',
        text: 'No URL fallback',
        attachments: [{ filename: 'local.bin' }],
      }),
    ),
    await capture(() => waProvider.sendMessage('err-400', { kind: 'text', text: 'x' })),
    await capture(() => waProvider.sendMessage('err-noid', { kind: 'text', text: 'x' })),
    await capture(() => waProvider.sendMessage('err-badjson', { kind: 'text', text: 'x' })),
    await capture(() => waProvider.sendMessage('err-array', { kind: 'text', text: 'x' })),
  ],
  verify: [
    waProvider.verifyWebhookSignature({ 'x-hub-signature-256': waSig }, waRawBody),
    waProvider.verifyWebhookSignature(
      { 'X-Hub-Signature-256': `  sha256=${hmac256(waSecret, waRawBody).toUpperCase()}  ` },
      waRawBody,
    ),
    waProvider.verifyWebhookSignature({ 'x-hub-signature-256': 'md5=1234' }, waRawBody),
    waProvider.verifyWebhookSignature({ 'x-hub-signature-256': waSig }, '{"tampered":true}'),
    waNoToken.verifyWebhookSignature({ 'x-hub-signature-256': waSig }, waRawBody),
  ],
  inbound: [
    captureSync(() =>
      waProvider.parseInbound({
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: 'w1',
                      from: '1555111',
                      timestamp: '1750000300',
                      type: 'text',
                      text: { body: 'Hi' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      waProvider.parseInbound({
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: 'w2',
                      from: '1555111',
                      timestamp: '1750000301',
                      type: 'button',
                      button: { payload: 'CONFIRM', text: 'Confirm' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      waProvider.parseInbound({
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: 'w3',
                      from: '1555111',
                      timestamp: '1750000302',
                      type: 'interactive',
                      interactive: {
                        type: 'list_reply',
                        list_reply: { id: 'opt_2', title: 'Two' },
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      waProvider.parseInbound({
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: 'w4',
                      from: '1555111',
                      timestamp: '1750000303',
                      type: 'location',
                      location: {
                        latitude: 37.7749,
                        longitude: -122.4194,
                        name: 'SF',
                        address: 'Market St',
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      waProvider.parseInbound({
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: 'w5',
                      from: '1555111',
                      timestamp: '1750000304',
                      type: 'document',
                      document: {
                        filename: 'f.pdf',
                        mime_type: 'application/pdf',
                        caption: 'Doc cap',
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() =>
      waProvider.parseInbound({
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { display_phone_number: '15559999' },
                },
              },
            ],
          },
        ],
      }),
    ),
    captureSync(() => waProvider.parseInbound(null)),
    captureSync(() => waProvider.parseInbound({ entry: [] })),
  ],
  secrets: whatsapp.channelWhatsappSecretDefinitions,
}

console.log(
  JSON.stringify({
    discord: discordResult,
    messenger: messengerResult,
    slack: slackResult,
    telegram: telegramResult,
    whatsapp: whatsappResult,
  }),
)
