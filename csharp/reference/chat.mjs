const samples = []
for (const name of ['alibaba', 'deepseek', 'moonshot', 'xai', 'zhipu', 'openai', 'minimax']) {
  const { createProvider } = await import('@molecule/api-ai-' + name)
  const provider = createProvider({ apiKey: 'fixture', baseUrl: 'http://127.0.0.1:39999' })
  for (const stream of [false, true]) {
    const options = {
      messages: [{ role: 'user', content: 'Question' }],
      system: 'Instructions',
      requestId: 'fixture',
      stream,
      maxTokens: 100,
      temperature: 0.6,
      tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
      toolChoice: 'auto',
    }
    const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
    const tool = { id: 'a', type: 'function', function: { name: 'lookup', arguments: '{"x":1}' } }
    const payload = stream
      ? [
          { choices: [{ delta: { content: 'Hi' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, ...tool }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          { choices: [], usage },
        ]
          .map((c) => 'data: ' + JSON.stringify(c) + '\n\n')
          .join('') + 'data: [DONE]\n\n'
      : JSON.stringify({
          choices: [
            { message: { content: 'Hi', tool_calls: [tool] }, finish_reason: 'tool_calls' },
          ],
          usage,
        })
    let request
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init.headers)
      if (headers.get('authorization') !== 'Bearer fixture') throw new Error('Bearer auth missing')
      request = { url, body: JSON.parse(init.body), id: headers.get('x-mol-request-id') }
      return new Response(payload, {
        headers: {
          'content-type': stream ? 'text/event-stream' : 'application/json',
          'x-request-id': 'trace',
        },
      })
    }
    const events = []
    for await (const event of provider.chat(options)) events.push(event)
    samples.push({ name, options, payload, request, events })
  }
}
console.log(JSON.stringify(samples))
