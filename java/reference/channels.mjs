import { createProvider as whatsapp } from '@molecule/api-channel-whatsapp'
import { createProvider as messenger } from '@molecule/api-channel-messenger'
import { createProvider as telegram } from '@molecule/api-channel-telegram'
import { generateKeyPairSync, sign, createHmac } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { createProvider as discord } from '@molecule/api-channel-discord'
import { createProvider as slack } from '@molecule/api-channel-slack'
const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey
  .export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('hex')
const clock = Date.now()
const now = new Date(clock).toISOString()
Date.now = () => clock
const ts = String(Math.floor(clock / 1000))
const secret = 'test-value'
const cases = []
let request, reply, status
const providers = [
  whatsapp({ accessToken: 'test', phoneNumberId: '123', appSecret: secret }),
  messenger({ pageAccessToken: 'test', appSecret: secret }),
  telegram({ botToken: 'test', webhookSecret: secret }),
  discord({ publicKey, botToken: 'test' }),
  slack({
    signingSecret: secret,
    webClient: {
      chat: {
        async postMessage(body) {
          request = {
            url: 'https://slack.com/api/chat.postMessage',
            authorization: 'Bearer test',
            body,
          }
          if (status !== 200) throw Object.assign(new Error(), { statusCode: status })
          return reply
        },
      },
    },
  }),
]
globalThis.fetch = async (url, options) => {
  assert.equal(options.method, 'POST')
  assert.equal(options.redirect, 'manual')
  request = { url, authorization: options.headers.Authorization, body: JSON.parse(options.body) }
  return Response.json(reply, { status })
}
for (const provider of providers) {
  const name = provider.name
  const features = provider.listSupportedFeatures()
  const input = []
  const sent = []
  const signatures = []
  for (let i = 0; i < 64; i++) {
    const id = String(i)
    const payloads = {
      whatsapp: [
        ...['text', 'document', 'button', 'interactive', 'location'].map((type) => ({
          entry: [
            {
              changes: [
                {
                  value: {
                    messages: [
                      {
                        from: id,
                        type,
                        timestamp: '1701000000',
                        [type]: {
                          body: id,
                          caption: 'photo',
                          mime_type: 'text/plain',
                          payload: 'action',
                          button_reply: { id },
                          latitude: 4,
                          longitude: 2,
                          name: 'city',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        })),
        {},
      ],
      messenger: [
        ...[
          { message: { text: 'test', attachments: [{ type: 'image', payload: { url: 'x' } }] } },
          { postback: { title: id } },
          { delivery: {} },
          { message: { quick_reply: { payload: id } } },
          {},
        ].map((m) => ({
          entry: [{ messaging: [{ sender: { id }, timestamp: 1701000000000, ...m }] }],
        })),
        null,
      ],
      telegram: [
        {
          message: {
            from: { id: i },
            date: 1701000000,
            caption: 'hi',
            message_thread_id: i,
            photo: [{ file_id: 'abc' }],
            document: { file_name: 'hello' },
          },
        },
        { edited_channel_post: { chat: { id: -i }, text: 'news' } },
        { callback_query: { data: 'hi', from: { id: i }, message: { message_thread_id: 5 } } },
        { inline_query: { query: 'q', from: { id: i } } },
        { message: { from: { id } } },
        null,
      ],
      discord: [
        { type: 2, channel: { id }, data: { name: 'hello' }, member: { user: { id } } },
        { type: 3, user: { id }, channel_id: 'ch', data: { custom_id: id } },
        {
          author: { id },
          content: 'hello',
          message: {
            attachments: [
              { url: 'https://example.test', filename: 'file', content_type: 'text/plain' },
              {},
            ],
          },
        },
        {},
        null,
        false,
      ],
      slack: [
        {
          type: 'event_callback',
          event: { text: 'hello', user: id, ts: '1701000000.1234', thread_ts: 't' },
        },
        { type: 'event_callback', event: {} },
        { command: '/hello', text: 'yay', user_id: id },
        'command=%2Fping&text=a+b%26z&user_id=' + id,
        {},
        null,
      ],
    }
    const payload = payloads[name][i % 6]
    let inbound
    try {
      inbound = provider.parseInbound(payload)
    } catch (error) {
      inbound = { error: error.message }
    }
    if (inbound.receivedAt && Math.abs(+inbound.receivedAt - clock) < 60000)
      inbound.receivedAt = now
    input.push({ payload, inbound })
    const to = 'room /🌍 ' + i
    const message = {
      kind: i % 7 === 1 ? 'media' : i % 2 ? 'plain' : 'rich',
      text: ['hello 🌎', '', undefined][i % 3],
      thread_id: i % 4 ? id : undefined,
      buttons:
        i % 5
          ? [
              { label: 'Y', value: 'y' },
              { label: 'N', value: 'n' },
            ]
          : [],
      attachments:
        i % 4
          ? [
              {
                url: 'https://example.test/img',
                contentType: 'image/png',
                caption: 'alt',
                filename: 'x',
              },
              { url: 'https://example.test/pdf', contentType: 'application/pdf' },
              { filename: 'none' },
            ]
          : [],
    }
    if (name === 'whatsapp' && i % 11 === 0)
      message.payload = { template: { name: 'hello', language: 'en', bodyParameters: [id, 'hi'] } }
    if (i % 6 === 2)
      message.buttons = Array.from({ length: 5 }, (_, k) => ({ label: 'k' + k, value: String(k) }))
    status = i % 8 === 7 ? 429 : 200
    reply =
      name === 'whatsapp'
        ? { messages: i % 8 === 5 ? [] : [{ id }] }
        : name === 'messenger'
          ? { message_id: id, error: i % 8 === 5 ? {} : undefined }
          : name === 'telegram'
            ? { ok: i % 8 !== 5, result: { message_id: i, date: 1701000000 } }
            : name === 'discord'
              ? { id, timestamp: '2025-01-01T10:00:00.236Z' }
              : { ok: i % 8 !== 5, ts: i % 8 === 6 ? undefined : '1701000000.1234' }
    request = null
    let result
    try {
      result = await provider.sendMessage(to, message)
    } catch (error) {
      result = { error: error.message }
    }
    assert.ok(request)
    if (result.deliveredAt && ['messenger', 'whatsapp'].includes(name)) {
      assert.ok(Math.abs(+result.deliveredAt - clock) < 60000)
      result.deliveredAt = now
    }
    sent.push({ to, message, request, reply, status, result })
    const body = 'α 🌍 ' + i
    const stamp = i % 5 ? ts : String(Number(ts) - 301)
    const headers = ['whatsapp', 'messenger'].includes(name)
      ? {
          'X-Hub-Signature-256':
            'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
        }
      : name === 'telegram'
        ? { 'X-Telegram-Bot-Api-Secret-Token': secret }
        : name === 'discord'
          ? {
              'X-Signature-Timestamp': stamp,
              'X-Signature-Ed25519': sign(
                null,
                Buffer.from(stamp + body),
                keys.privateKey,
              ).toString('hex'),
            }
          : {
              'X-Slack-Request-Timestamp': stamp,
              'X-Slack-Signature':
                'v0=' +
                createHmac('sha256', secret)
                  .update('v0:' + stamp + ':' + body)
                  .digest('hex'),
            }
    for (const [h, b] of [
      [headers, body],
      [headers, body + '!'],
      [{}, body],
      [Object.fromEntries(Object.keys(headers).map((k) => [k, 'bad'])), body],
    ])
      signatures.push({ headers: h, body: b, ok: provider.verifyWebhookSignature(h, b) })
  }
  cases.push({ name, features, input, sent, signatures })
}
process.stdout.write(JSON.stringify({ cases, now, publicKey }))
