import { createProvider } from '@molecule/api-channel-slack'

const [message, input] = process.argv.slice(2).map(JSON.parse)
let request
const provider = createProvider({
  signingSecret: 'rust-slack-signing-fixture',
  webClient: {
    chat: {
      async postMessage(value) {
        request = value
        return { ok: true, ts: '1760000000.123456', channel: 'rust-slack-room' }
      },
    },
  },
})
const result = await provider.sendMessage('rust-slack-room', message)
const verify = input.signed.map(({ headers, body }) =>
  provider.verifyWebhookSignature(headers, body),
)
const inbound = input.inbound.map((payload) => {
  try {
    const parsed = provider.parseInbound(payload)
    if (typeof payload === 'string' || payload.command) delete parsed.receivedAt
    return parsed
  } catch {
    return null
  }
})
process.stdout.write(
  JSON.stringify({ request, result, features: provider.listSupportedFeatures(), verify, inbound }),
)
