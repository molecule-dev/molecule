import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-ai-anthropic'

// Only the local fixture is reachable from this npm reference process.
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), 'http://127.0.0.1:19000/v1/messages')
  assert.equal(JSON.parse(options.body).stream, false)
  return Response.json({
    content: [{ type: 'text', text: 'answer' }],
    usage: { input_tokens: 2, output_tokens: 3 },
  })
}
const client = createProvider({ baseUrl: 'http://127.0.0.1:19000', apiKey: 'fixture' })
const events = []
for await (const event of client.chat({
  stream: false,
  maxTokens: 12,
  messages: [{ role: 'user', content: 'sample' }],
})) {
  const { provider, ...normalized } = event
  events.push(normalized)
}
console.log(JSON.stringify(events))
