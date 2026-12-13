import { createProvider as google } from '@molecule/api-ai-google'
import { createProvider as local } from '@molecule/api-ai-local'

const out = {}

// Google Gemini non-streaming + streaming + tool use + thoughtSignature + cache subtraction
{
  const provider = google({
    apiKey: 'contract-only',
    baseUrl: 'https://generativelanguage.googleapis.com',
  })
  let req
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers)
    req = {
      url: String(url),
      method: init.method,
      key: headers.get('x-goog-api-key'),
      body: JSON.parse(init.body),
    }
    return Response.json({
      responseId: 'resp_g1',
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              { text: 'Thinking...', thought: true },
              { text: 'Hello from Gemini' },
              { functionCall: { name: 'lookup', args: { id: 7 } }, thoughtSignature: 'c2lnMTIz' },
            ],
          },
          groundingMetadata: { webSearchQueries: ['molecule java'] },
        },
      ],
      usageMetadata: {
        promptTokenCount: 100,
        cachedContentTokenCount: 30,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 10,
      },
    })
  }
  const events = []
  for await (const ev of provider.chat({
    messages: [{ role: 'user', content: 'Hi' }],
    system: 'Be brief',
    stream: false,
    tools: [
      {
        name: 'lookup',
        description: 'Look up item',
        parameters: { type: 'object', properties: { id: { type: 'number' } } },
        execute: async () => ({}),
      },
    ],
  })) {
    events.push(ev)
  }
  out.google = { name: provider.name, req, events }
}

// Local keyless provider
{
  const provider = local({ baseUrl: 'http://localhost:11434/v1' })
  let req
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers)
    req = {
      url: String(url),
      method: init.method,
      authorization: headers.get('authorization'),
      body: JSON.parse(init.body),
    }
    return Response.json({
      id: 'chatcmpl-local-1',
      model: 'llama3.1',
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'Hello local',
            tool_calls: [
              {
                id: 'tc_1',
                type: 'function',
                function: { name: 'ping', arguments: '{"ok":true}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 6 },
    })
  }
  const events = []
  for await (const ev of provider.chat({
    messages: [{ role: 'user', content: 'Ping' }],
    system: 'Local sys',
    stream: false,
    tools: [
      {
        name: 'ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({}),
      },
    ],
  })) {
    events.push(ev)
  }
  out.local = { name: provider.name, req, events }
}

console.log(JSON.stringify(out))
