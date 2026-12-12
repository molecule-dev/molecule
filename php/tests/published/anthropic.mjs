import { createProvider } from '@molecule/api-ai-anthropic'

// Only exercise the published adapter against deterministic HTTP fixtures.
const baseUrl = 'https://adapter.invalid'
const provider = createProvider({ baseUrl, apiKey: 'fixture-only' })
const cases = []
for (const stream of [false, true]) {
  const params = {
    requestId: 'test-request',
    model: 'fixture',
    stream,
    system: 'instructions',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'background' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'sample' },
          { type: 'image', mediaType: 'image/png', data: 'AA==' },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'a/b', name: 'lookup', input: { id: 4 } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a/b', content: 'value' }] },
    ],
    tools: [{ name: 'lookup', description: 'test', parameters: { type: 'object' } }],
    toolChoice: 'required',
    cacheControl: { type: 'ephemeral' },
    endUserId: 'example',
    speed: 'fast',
    thinking: stream ? { effort: 'high' } : { budgetTokens: 1400 },
  }
  const usage = { input_tokens: 5, cache_read_input_tokens: 10 }
  const result = stream
    ? [
        { type: 'message_start', message: { id: 'response', model: 'fixture', usage } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'sample' } },
        {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 't', name: 'lookup' },
        },
        {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: '{"id":2}' },
        },
        { type: 'content_block_stop' },
        { type: 'message_delta', usage: { output_tokens: 8 } },
        { type: 'message_stop' },
      ]
        .map((frame) => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n')
        .join('')
    : JSON.stringify({
        content: [
          { type: 'text', text: 'sample' },
          { type: 'tool_use', id: 't', name: 'lookup', input: { id: 2 } },
        ],
        usage: { ...usage, output_tokens: 8 },
      })
  let request
  globalThis.fetch = async (url, options) => {
    if (url !== baseUrl + '/v1/messages') throw new Error('Unexpected request')
    request = { body: JSON.parse(options.body), headers: options.headers }
    return new Response(result, {
      headers: {
        'request-id': 'trace',
        'Content-Type': stream ? 'text/event-stream' : 'application/json',
      },
    })
  }
  const events = []
  for await (const event of provider.chat(params)) events.push(event)
  cases.push({ params, request, events, result })
}
process.stdout.write(JSON.stringify(cases))
