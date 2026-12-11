import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [entry, fixtureUrl] = process.argv.slice(2)
assert.equal(new URL(fixtureUrl).hostname, '127.0.0.1')
const baseUrl = 'https://dashscope-us.aliyuncs.com/compatible-mode'
const fetchFixture = globalThis.fetch
globalThis.fetch = (url, options) => {
  assert.equal(url, `${baseUrl}/v1/responses`)
  return fetchFixture(`${fixtureUrl}/v1/responses`, options)
}
const { createProvider } = await import(pathToFileURL(entry))
const provider = createProvider({ baseUrl, apiKey: 'rust-alibaba-fixture' })
const request = {
  model: 'qwen4-max',
  system: 'rust system prompt',
  endUserId: 'rust-alibaba-user',
  messages: [],
  stream: false,
  serverTools: [{ type: 'web_search', name: 'search' }],
}

async function collect(params) {
  const events = []
  for await (const event of provider.chat(params)) {
    assert.notEqual(event.type, 'error')
    if (event.type === 'tool_use' || event.type === 'done') events.push(event)
  }
  return events
}

const first = await collect(request)
const call = first.find((event) => event.type === 'tool_use')
assert.ok(call?.signature)
const replay = await collect({
  ...request,
  messages: [{ role: 'assistant', content: [call] }],
})
process.stdout.write(JSON.stringify({ first, replay }))
