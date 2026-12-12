import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [entry, baseUrl] = process.argv.slice(2)
assert.equal(new URL(baseUrl).hostname, '127.0.0.1')
for (const method of ['log', 'info', 'warn', 'error']) console[method] = () => {}
const { createProvider, aiAlibabaSecretDefinitions } = await import(pathToFileURL(entry))
const observations = []
const provider = createProvider({
  apiKey: 'rust-dashscope-fixture',
  baseUrl,
  modelMap: { 'qwen4-max': 'rust-qwen-fixture' },
  onRateLimit: ({ retryInMs, ...observation }) => {
    assert.equal(retryInMs >= 0 && retryInMs < 500, true)
    observations.push(observation)
  },
})
const options = {
  requestId: 'rust-alibaba-published',
  endUserId: 'rust-conformance',
  system: 'rust system prompt',
  messages: [{ role: 'user', content: 'rust fixture' }],
  maxTokens: 256,
}

async function snapshot(request) {
  const events = []
  for await (const event of provider.chat(request)) {
    if (event.type === 'text' || event.type === 'thinking' || event.type === 'tool_use')
      events.push(event)
    if (event.type === 'done') {
      events.push({
        type: event.type,
        usage: event.usage,
        ...(request.stream
          ? { provider: { requestId: event.provider.requestId, endpoint: event.provider.endpoint } }
          : {}),
      })
    }
    assert.notEqual(event.type, 'error')
  }
  return events
}

const streaming = await snapshot({
  ...options,
  cacheControl: { type: 'ephemeral' },
  thinking: { budgetTokens: 100, effort: 'medium' },
  temperature: 0.5,
  stream: true,
})
const buffered = await snapshot({
  ...options,
  toolChoice: { type: 'tool', name: 'lookup' },
  tools: [{ name: 'lookup', description: 'Rust fixture lookup', parameters: { type: 'object' } }],
  temperature: 0.25,
  extraBody: { top_p: 0.9, model: 'rust-ignored-override', stream: true },
  stream: false,
})
const rejected = []
for (const content of ['rust-quota', 'rust-context']) {
  for await (const event of provider.chat({ ...options, messages: [{ role: 'user', content }] })) {
    assert.equal(event.type, 'error')
    rejected.push(event)
  }
}
const recovered = await snapshot({
  ...options,
  messages: [{ role: 'user', content: 'rust-overload' }],
  stream: false,
})
process.stdout.write(
  JSON.stringify({
    streaming,
    buffered,
    rejected,
    recovered,
    observations,
    secrets: aiAlibabaSecretDefinitions,
  }),
)
