import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createProvider, channelDiscordSecretDefinitions } = await import(
  pathToFileURL(process.argv[2])
)
const { baseUrl, message, inbound, publicKey, signed } = JSON.parse(process.argv[3])
const provider = createProvider({
  botToken: 'rust-discord-fixture',
  apiBaseUrl: baseUrl,
  publicKey,
})
const delivered = await provider.sendMessage('rust-room/a', message)
let delegatedRequest
const delegated = await createProvider({
  rest: {
    async post(route, { body }) {
      delegatedRequest = { route, body }
      return { id: 'rust-delegated', timestamp: '2026-03-07T23:00:00.123+00:00' }
    },
  },
}).sendMessage('rust-room/a', message)

for (const room of ['rust-array', 'rust-malformed', 'rust-rejected', 'rust-redirect']) {
  await assert.rejects(provider.sendMessage(room, message), (error) => {
    return !error.message.includes('rust-response-private')
  })
}

const events = inbound.map((payload) => {
  const normalized = provider.parseInbound(payload)
  assert.ok(normalized.receivedAt instanceof Date)
  delete normalized.receivedAt
  return normalized
})
const signatureResults = signed.map(({ headers, body }) =>
  provider.verifyWebhookSignature(headers, Uint8Array.from(body)),
)
process.stdout.write(
  JSON.stringify({
    delivered,
    delegated,
    delegatedRequest,
    events,
    signatureResults,
    features: provider.listSupportedFeatures(),
    secrets: channelDiscordSecretDefinitions,
  }),
)
