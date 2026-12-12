import { createProvider } from '@molecule/api-ai-anthropic'
const endpoint = 'http://127.0.0.1:39999'
const provider = createProvider({ baseUrl: endpoint, apiKey: '' })
const cases = []
for (const stream of [false, true]) {
  const options = {
    requestId: 'fixture',
    messages: [
      { role: 'system', content: 'Second' },
      { role: 'user', content: 'Question' },
    ],
    system: 'First',
    stream,
    cacheControl: { type: 'ephemeral' },
    tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
    toolChoice: 'required',
    extraBody: { model: 'ignored', top_p: 0.7 },
    endUserId: 'example',
  }
  const chunks = [
    { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 2, output_tokens: 0 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'a', name: 'lookup' },
    },
    ...['{"x":', '1}'].map((partial_json) => ({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json },
    })),
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
  const payload = stream
    ? chunks.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('')
    : JSON.stringify({
        content: [
          { type: 'text', text: 'Hi' },
          { type: 'tool_use', id: 'a', name: 'lookup', input: { x: 1 } },
        ],
        usage: { input_tokens: 2, output_tokens: 1 },
      })
  let request
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers)
    request = {
      url,
      body: JSON.parse(init.body),
      version: headers.get('anthropic-version'),
      requestId: headers.get('x-mol-request-id'),
      auth: headers.has('x-api-key'),
    }
    return new Response(payload, {
      headers: {
        'content-type': stream ? 'text/event-stream' : 'application/json',
        'request-id': 'trace',
      },
    })
  }
  const events = []
  for await (const event of provider.chat(options)) events.push(event)
  cases.push({ options, payload, request, events })
}
console.log(JSON.stringify(cases))
