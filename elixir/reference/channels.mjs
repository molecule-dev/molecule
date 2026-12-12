import { generateKeyPairSync, sign, createHmac } from 'node:crypto'
import { createProvider as createDiscord } from '@molecule/api-channel-discord'
import { createProvider as createMessenger } from '@molecule/api-channel-messenger'
import { createProvider as createSlack } from '@molecule/api-channel-slack'
import { createProvider as createTelegram } from '@molecule/api-channel-telegram'
import { createProvider as createWhatsApp } from '@molecule/api-channel-whatsapp'

const calls = []
const realFetch = globalThis.fetch
let nextResponse = { status: 200, body: '{}' }
globalThis.fetch = async (url, init = {}) => {
  calls.push({
    url: String(url),
    method: init.method ?? 'GET',
    headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()),
    body: init.body ? JSON.parse(String(init.body)) : null,
  })
  return new Response(
    typeof nextResponse.body === 'string' ? nextResponse.body : JSON.stringify(nextResponse.body),
    {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    },
  )
}

// 1. Discord
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const spki = publicKey.export({ format: 'der', type: 'spki' })
const pubHex = spki.subarray(spki.length - 32).toString('hex')
const discordTs = '1700000000'
const discordRaw = '{"type":1}'
const discordSig = sign(null, Buffer.from(discordTs + discordRaw), privateKey).toString('hex')
const discord = createDiscord({
  botToken: 'disc-tok',
  publicKey: pubHex,
  apiBaseUrl: 'https://discord.test/v10',
})
nextResponse = { status: 200, body: { id: 'm1', timestamp: '2026-03-01T12:00:00.000Z' } }
const discSend = await discord.sendMessage('chan-1', {
  kind: 'rich',
  text: 'Hello',
  buttons: [{ label: 'Yes', value: 'yes' }],
  attachments: [{ url: 'https://img.test/a.png', contentType: 'image/png', caption: 'pic' }],
  thread_id: 'thr-1',
})
const discReq = calls.pop()
const discVerifyGood = discord.verifyWebhookSignature(
  { 'X-Signature-Ed25519': discordSig, 'X-Signature-Timestamp': discordTs },
  discordRaw,
)
const discVerifyBad = discord.verifyWebhookSignature(
  { 'X-Signature-Ed25519': '00'.repeat(64), 'X-Signature-Timestamp': discordTs },
  discordRaw,
)
const discInbound = [
  { type: 2, channel_id: 'c1', member: { user: { id: 'u1' } }, data: { name: 'ping' } },
  { type: 3, channel: { id: 'c2' }, user: { id: 'u2' }, data: { custom_id: 'yes' } },
  {
    content: 'hi',
    channel_id: 'c3',
    author: { id: 'u3' },
    message: {
      attachments: [{ filename: 'a.txt', content_type: 'text/plain', url: 'https://x/a' }],
    },
  },
].map((p) => {
  const r = discord.parseInbound(p)
  delete r.receivedAt
  return r
})

// 2. Messenger
const msgrSecret = 'fb-secret'
const msgr = createMessenger({
  pageAccessToken: 'fb-tok',
  appSecret: msgrSecret,
  apiBaseUrl: 'https://fb.test',
})
const msgrSends = []
for (const msg of [
  { kind: 'text', text: 'Hi' },
  {
    kind: 'rich',
    text: 'Pick',
    buttons: [
      { label: 'A', value: 'a' },
      { label: 'B', value: 'b' },
    ],
  },
  {
    kind: 'rich',
    text: 'Many',
    buttons: [
      { label: '1', value: '1' },
      { label: '2', value: '2' },
      { label: '3', value: '3' },
      { label: '4', value: '4' },
    ],
  },
  { kind: 'media', attachments: [{ url: 'https://cdn.test/v.mp4' }] },
]) {
  nextResponse = { status: 200, body: { message_id: 'mid-1' } }
  const res = await msgr.sendMessage('psid-1', msg)
  msgrSends.push({ req: calls.pop(), messageId: res.messageId })
}
const msgrBody = '{"entry":[]}'
const msgrSig = 'sha256=' + createHmac('sha256', msgrSecret).update(msgrBody).digest('hex')
const msgrVerifyGood = msgr.verifyWebhookSignature({ 'X-Hub-Signature-256': msgrSig }, msgrBody)
const msgrVerifyBad = msgr.verifyWebhookSignature(
  { 'X-Hub-Signature-256': 'sha256=deadbeef' },
  msgrBody,
)
const msgrInbound = [
  {
    entry: [
      {
        messaging: [
          {
            sender: { id: 's1' },
            timestamp: 1700000000000,
            message: {
              text: 'yo',
              quick_reply: { payload: 'qr1' },
              attachments: [{ type: 'image', payload: { url: 'https://x/i.png' } }],
            },
          },
        ],
      },
    ],
  },
  {
    entry: [
      {
        messaging: [
          {
            sender: { id: 's2' },
            timestamp: 1700000000000,
            postback: { payload: 'PB', title: 'T' },
          },
        ],
      },
    ],
  },
  {
    entry: [
      {
        messaging: [{ sender: { id: 's3' }, timestamp: 1700000000000, delivery: { mids: ['m'] } }],
      },
    ],
  },
].map((p) => msgr.parseInbound(p))

// 3. Slack
const slackSecret = 'slack-sec'
const slackTs = String(Math.floor(Date.now() / 1000))
const slackBody = 'command=%2Fhelp&text=me&user_id=U1'
const slackSig =
  'v0=' + createHmac('sha256', slackSecret).update(`v0:${slackTs}:${slackBody}`).digest('hex')
const slackPayloads = []
const slack = createSlack({
  signingSecret: slackSecret,
  webClient: {
    chat: {
      async postMessage(p) {
        slackPayloads.push(p)
        return { ok: true, ts: '1700000000.500' }
      },
    },
  },
})
const slackRes = await slack.sendMessage('C1', {
  kind: 'rich',
  text: 'Deploy?',
  thread_id: '1699999999.001',
  buttons: [{ label: 'Go', value: 'go' }],
  attachments: [
    { filename: 'img', url: 'https://x/i.png', contentType: 'image/png', caption: 'cap1' },
    { filename: 'doc', url: 'https://x/d.pdf', contentType: 'application/pdf', caption: 'cap2' },
  ],
})
const slackVerifyGood = slack.verifyWebhookSignature(
  { 'x-slack-signature': slackSig, 'x-slack-request-timestamp': slackTs },
  slackBody,
)
const slackVerifyBad = slack.verifyWebhookSignature(
  { 'x-slack-signature': 'v0=bad', 'x-slack-request-timestamp': slackTs },
  slackBody,
)
const slackInbound = [
  slackBody,
  {
    type: 'event_callback',
    event: { user: 'U2', text: 'hello', thread_ts: '1700000000.1', ts: '1700000001.0' },
  },
].map((p) => {
  const r = slack.parseInbound(p)
  if (typeof p === 'string') delete r.receivedAt
  return r
})

// 4. Telegram
const tg = createTelegram({
  botToken: 'tg-tok',
  webhookSecret: 'tg-sec',
  apiBaseUrl: 'https://tg.test',
})
const tgSends = []
for (const msg of [
  { kind: 'text', text: '<b>Hi</b>', thread_id: '42', buttons: [{ label: 'OK', value: 'ok' }] },
  {
    kind: 'media',
    text: 'cap',
    attachments: [{ url: 'https://x/a.jpg', filename: 'a.jpg', contentType: 'image/jpeg' }],
  },
  { kind: 'media', attachments: [{ url: 'https://x/a.pdf', filename: 'a.pdf', caption: 'pdf' }] },
]) {
  nextResponse = { status: 200, body: { ok: true, result: { message_id: 99, date: 1700000000 } } }
  const res = await tg.sendMessage('12345', msg)
  tgSends.push({ req: calls.pop(), res })
}
const tgVerifyGood = tg.verifyWebhookSignature({ 'X-Telegram-Bot-Api-Secret-Token': 'tg-sec' }, '')
const tgVerifyBad = tg.verifyWebhookSignature({ 'X-Telegram-Bot-Api-Secret-Token': 'wrong' }, '')
const tgInbound = [
  {
    message: {
      from: { id: 7 },
      date: 1700000000,
      caption: 'pic',
      message_thread_id: 3,
      photo: [{ file_id: 's' }, { file_id: 'big', file_unique_id: 'u1' }],
    },
  },
  { callback_query: { from: { id: 8 }, data: 'btn_1', message: { message_thread_id: 4 } } },
  { inline_query: { from: { id: 9 }, query: 'cats' } },
].map((p) => {
  const r = tg.parseInbound(p)
  if (!p.message) delete r.receivedAt
  return r
})

// 5. WhatsApp
const waSecret = 'wa-sec'
const wa = createWhatsApp({
  accessToken: 'wa-tok',
  phoneNumberId: 'PN1',
  appSecret: waSecret,
  apiBaseUrl: 'https://wa.test',
})
const waSends = []
for (const msg of [
  { kind: 'text', text: 'Hello WA' },
  {
    kind: 'rich',
    text: 'Choose',
    buttons: [
      { label: '1', value: 'v1' },
      { label: '2', value: 'v2' },
      { label: '3', value: 'v3' },
      { label: '4', value: 'v4' },
    ],
  },
  {
    kind: 'media',
    text: 'doc cap',
    attachments: [{ url: 'https://x/f.pdf', filename: 'f.pdf', contentType: 'application/pdf' }],
  },
  {
    kind: 'text',
    payload: { template: { name: 'hello_world', language: 'en_US', bodyParameters: ['Ada'] } },
  },
]) {
  nextResponse = { status: 200, body: { messages: [{ id: 'wamid.1' }] } }
  const res = await wa.sendMessage('15551234567', msg)
  waSends.push({ req: calls.pop(), messageId: res.messageId })
}
const waBody = '{"object":"whatsapp_business_account"}'
const waSig = 'sha256=' + createHmac('sha256', waSecret).update(waBody).digest('hex')
const waVerifyGood = wa.verifyWebhookSignature({ 'x-hub-signature-256': waSig }, waBody)
const waVerifyBad = wa.verifyWebhookSignature({ 'x-hub-signature-256': 'bad' }, waBody)
const waInbound = [
  {
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                { from: '1555', timestamp: '1700000000', type: 'text', text: { body: 'hey' } },
              ],
            },
          },
        ],
      },
    ],
  },
  {
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  from: '1555',
                  timestamp: '1700000000',
                  type: 'interactive',
                  interactive: { button_reply: { id: 'b1', title: 'B1' } },
                },
              ],
            },
          },
        ],
      },
    ],
  },
  {
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  from: '1555',
                  timestamp: '1700000000',
                  type: 'location',
                  location: { latitude: 1.5, longitude: 2.5, name: 'HQ', address: '1 Main' },
                },
              ],
            },
          },
        ],
      },
    ],
  },
  {
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  from: '1555',
                  timestamp: '1700000000',
                  type: 'image',
                  image: { mime_type: 'image/png', caption: 'look' },
                },
              ],
            },
          },
        ],
      },
    ],
  },
  {
    entry: [
      {
        changes: [
          { value: { metadata: { display_phone_number: '1999' }, statuses: [{ id: 'x' }] } },
        ],
      },
    ],
  },
].map((p) => {
  const r = wa.parseInbound(p)
  if (!p.entry[0].changes[0].value.messages) delete r.receivedAt
  return r
})

globalThis.fetch = realFetch
console.log(
  JSON.stringify({
    discord: {
      pubHex,
      ts: discordTs,
      raw: discordRaw,
      sig: discordSig,
      send: discSend,
      req: discReq,
      verifyGood: discVerifyGood,
      verifyBad: discVerifyBad,
      features: discord.listSupportedFeatures(),
      inbound: discInbound,
    },
    messenger: {
      sends: msgrSends,
      body: msgrBody,
      sig: msgrSig,
      verifyGood: msgrVerifyGood,
      verifyBad: msgrVerifyBad,
      features: msgr.listSupportedFeatures(),
      inbound: msgrInbound,
    },
    slack: {
      ts: slackTs,
      body: slackBody,
      sig: slackSig,
      payload: slackPayloads[0],
      res: slackRes,
      verifyGood: slackVerifyGood,
      verifyBad: slackVerifyBad,
      features: slack.listSupportedFeatures(),
      inbound: slackInbound,
    },
    telegram: {
      sends: tgSends,
      verifyGood: tgVerifyGood,
      verifyBad: tgVerifyBad,
      features: tg.listSupportedFeatures(),
      inbound: tgInbound,
    },
    whatsapp: {
      sends: waSends,
      body: waBody,
      sig: waSig,
      verifyGood: waVerifyGood,
      verifyBad: waVerifyBad,
      features: wa.listSupportedFeatures(),
      inbound: waInbound,
    },
  }),
)
