import assert from 'node:assert/strict'

import { setTransport } from '@molecule/api-emails'
import { provider } from '@molecule/api-emails-inbound-mailgun'

const [input, replyData] = process.argv.slice(2).map(JSON.parse)
const messages = await Promise.all(
  input.deliveries.map((body) => provider.parseWebhookPayload({}, body)),
)
const signatures = await Promise.all(
  input.signatures.map((body) => provider.verifySignature({}, Buffer.from(body))),
)
let sent
setTransport({
  async sendMail(message) {
    sent = {
      ...message,
      headers: Object.fromEntries(
        Object.entries(message.headers).map(([name, value]) => [name.toLowerCase(), value]),
      ),
      attachments: message.attachments.map((attachment) => ({
        ...attachment,
        content: Array.from(attachment.content),
      })),
    }
    return { accepted: [sent.to], rejected: [], messageId: 'rust-reference-reply' }
  },
})
const reply = await provider.replyTo(messages[0], replyData)
delete process.env.MAILGUN_API_KEY
await assert.rejects(provider.verifySignature({}, Buffer.from(input.signatures[0])))
process.stdout.write(
  JSON.stringify({ messages, signatures, supportsReply: provider.supportsReply(), reply, sent }),
)
