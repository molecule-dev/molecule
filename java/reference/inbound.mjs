import * as api from '@molecule/api-emails-inbound'
const out = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  out.push(e.message)
}
const headers = { source: 'test' },
  body = 'body',
  email = { id: 'a' },
  reply = { subject: 'b' }
for (const mode of [0, 1, 2]) {
  const provider = {
    parseWebhookPayload(h, b) {
      out.push(h === headers, b === body)
      return email
    },
    verifySignature(h, b) {
      return h === headers && b === body
    },
    supportsReply() {
      return mode === 2
    },
    ...(mode
      ? {
          replyTo(e, r) {
            out.push(e === email, r === reply)
            return { id: 'ok' }
          },
        }
      : {}),
  }
  api.setProvider(provider)
  out.push(api.getProvider() === provider, api.hasProvider(), api.supportsReply())
  out.push(
    (await api.parseWebhookPayload(headers, body)) === email,
    await api.verifySignature(headers, body),
  )
  try {
    out.push(await api.replyTo(email, reply))
  } catch (e) {
    out.push(e.message)
  }
}
console.log(JSON.stringify(out))
