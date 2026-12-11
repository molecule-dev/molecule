import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, apiBaseUrl] = process.argv.slice(2)
const { TelegramChannelProvider, channelTelegramSecretDefinitions } = await import(
  pathToFileURL(module)
)
const provider = new TelegramChannelProvider({
  botToken: '123:rust-fixture',
  webhookSecret: 'rust-telegram-fixture',
  defaultParseMode: 'MarkdownV2',
  apiBaseUrl,
  timeoutMs: 3000,
})
assert.equal(provider.name, 'telegram')
const features = provider.listSupportedFeatures()
const checks = [
  {},
  { 'X-TELEGRAM-BOT-API-SECRET-TOKEN': 'rust-telegram-fixture' },
  { 'x-telegram-bot-api-secret-token': 'rust-telegram-forged' },
].map((headers) => provider.verifyWebhookSignature(headers, 'rust-fixture'))

const updates = [
  {
    message: {
      from: { id: 123.0 },
      chat: { id: -456 },
      text: '',
      caption: 'rust-caption',
      date: 1_760_000_000.125,
      message_thread_id: 42.0,
    },
  },
  { edited_message: { from: { id: 456 }, text: 'rust-edited', date: 1_760_000_001 } },
  { channel_post: { chat: { id: -456 }, text: 'rust-channel', date: 1_760_000_002 } },
  {
    edited_channel_post: {
      chat: { id: -123 },
      message_thread_id: 42,
      date: 1_760_000_003,
      caption: 'rust-image',
      photo: [{ file_id: 'rust-small' }, { file_id: 'rust-large', file_unique_id: 'rust-largest' }],
      document: { file_name: 'rust-doc.pdf', mime_type: 'application/pdf' },
    },
  },
  { callback_query: { from: { id: 321 }, data: 'rust-action', message: { message_thread_id: 5 } } },
  { inline_query: { from: { id: 123 }, query: 'rust-inline' } },
]
const inbound = updates.map((update, index) => {
  const result = provider.parseInbound(update)
  if (index >= 4) delete result.receivedAt
  return result
})
assert.throws(() => provider.parseInbound({ message: { from: { id: 9007199254740992 } } }))
assert.throws(() =>
  provider.parseInbound({ message: false, edited_message: updates[1].edited_message }),
)

const messages = [
  {
    kind: 'rich',
    text: 'rust-rich',
    buttons: [{ label: 'Rust', value: 'rust-action' }],
    thread_id: '0x141',
  },
  { kind: 'text', text: '', thread_id: '0o52' },
  { kind: 'text', text: 'rust-literal', thread_id: 'rust-topic' },
  {
    kind: 'media',
    attachments: [
      {
        filename: 'rust-image.webp',
        url: 'https://example.test/rust-photo',
        caption: 'rust-caption',
      },
    ],
  },
  {
    kind: 'media',
    text: 'rust-document-text',
    attachments: [
      {
        filename: 'rust-doc.pdf',
        url: 'https://example.test/rust-document',
        caption: 'rust-alternate',
      },
    ],
  },
]
const sent = []
for (const message of messages) sent.push(await provider.sendMessage('rust-chat', message))
for (const text of ['rust-denied', 'rust-bad-response', 'rust-error-envelope']) {
  await assert.rejects(provider.sendMessage('rust-chat', { kind: 'text', text }), (error) => {
    assert.doesNotMatch(error.message, /rust-private|123:rust-fixture/)
    return true
  })
}
process.stdout.write(
  JSON.stringify({
    features,
    checks,
    updates,
    inbound,
    messages,
    sent,
    secrets: channelTelegramSecretDefinitions,
  }),
)
