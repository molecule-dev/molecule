import { createProvider } from '@molecule/api-ai-anthropic'
import { bond } from '@molecule/api-bond'
bond('logger', { debug() {}, error() {}, warn() {}, info() {}, trace() {} })
const output = []
const baseUrl = 'https://adapter.invalid'
const error = (message) => JSON.stringify({ error: { code: 'example', message } })
const frame = (type, fields) => 'data: ' + JSON.stringify({ type, ...fields }) + '\n\n'
const nativeTimeout = globalThis.setTimeout
globalThis.setTimeout = (fn, _ms, ...args) => nativeTimeout(fn, 0, ...args)
Math.random = () => 0
for (const [status, body, stream = false, after, success = false] of [
  [401, 'hidden'],
  [400, error('Credit balance')],
  [400, error('token limit')],
  [400, 'prompt is too long'],
  [400, 'bad request'],
  [403, error('hidden')],
  [500, 'hidden'],
  [200, 'not-json'],
  [0, 'disconnected'],
  [429, error('slow down'), false, '0'],
  [529, 'overloaded'],
  [503, 'unavailable', false, '120'],
  [429, error('recover'), false, '2', true],
  ...['rate_limit_error', 'overloaded_error', 'unknown'].map((type) => [
    200,
    frame('error', { error: { type, message: 'hidden' } }),
    true,
  ]),
  [200, frame('message_start', { request_id: 'different' }), true],
  [
    200,
    frame('content_block_start', {
      content_block: { type: 'tool_use', id: 'tool', name: 'demo' },
    }) +
      frame('content_block_delta', {
        delta: { type: 'input_json_delta', partial_json: '{"key":42}' },
      }),
    true,
  ],
  [200, frame('ping', {}), true],
  [200, frame('content_block_delta', { delta: { type: 'text_delta', text: 'end' } }).trim(), true],
]) {
  const notices = [],
    events = []
  let attempts = 0
  const provider = createProvider({
    baseUrl,
    apiKey: 'fixture-only',
    onRateLimit: (n) => notices.push(n),
  })
  globalThis.fetch = async (url) => {
    if (url !== baseUrl + '/v1/messages') throw Error('Unexpected request')
    attempts++
    if (!status) throw Error('transport failed')
    if (success && attempts > 1) return new Response('{}')
    return new Response(body, { status, headers: after ? { 'retry-after': after } : {} })
  }
  const params = {
    messages: [{ role: 'user', content: 'fixture' }],
    model: 'fixture',
    requestId: 'test',
    stream,
  }
  for await (const event of provider.chat(params)) events.push(event)
  output.push({ status, body, after, success, params, attempts, events, notices })
}
process.stdout.write(JSON.stringify(output))
