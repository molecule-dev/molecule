import { createProvider as alibaba } from '@molecule/api-ai-alibaba'
import { createProvider as deepseek } from '@molecule/api-ai-deepseek'
import { createProvider as xai } from '@molecule/api-ai-xai'
import { createProvider as moonshot } from '@molecule/api-ai-moonshot'
import { createProvider as minimax } from '@molecule/api-ai-minimax'
import { createProvider as zhipu } from '@molecule/api-ai-zhipu'
import * as ai from '@molecule/api-ai'
import { createProvider as anthropic } from '@molecule/api-ai-anthropic'
import { createProvider as openai } from '@molecule/api-ai-openai'

const access = []
function snapshot() {
  let error
  try {
    ai.requireProvider()
  } catch (e) {
    error = e.message
  }
  access.push({
    name: ai.getProvider()?.name ?? null,
    names: [...ai.getAllProviders().keys()],
    error: error ?? null,
    has: ai.hasProvider(),
    named: ai.getProviderByName('primary')?.name ?? null,
  })
}
snapshot()
ai.setProvider('primary', { name: 'one' })
snapshot()
ai.setProvider('secondary', { name: 'two' })
snapshot()
ai.setProvider({ name: 'explicit' })
snapshot()
const cases = [],
  images = []
for (const [createProvider, baseUrl, response] of [
  [
    anthropic,
    'https://api.anthropic.com',
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Good morning' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 4, output_tokens: 2 },
    },
  ],
  [
    openai,
    'https://api.openai.com',
    {
      id: 'resp_1',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Good morning' }],
        },
      ],
      usage: { input_tokens: 4, output_tokens: 2 },
    },
  ],
  [
    openai,
    'https://example.invalid',
    {
      choices: [{ message: { role: 'assistant', content: 'Good morning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
  ],
  [
    alibaba,
    'https://dashscope-us.aliyuncs.com/compatible-mode',
    {
      choices: [{ message: { role: 'assistant', content: 'Good morning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
  ],
  [
    deepseek,
    'https://api.deepseek.com',
    {
      choices: [{ message: { role: 'assistant', content: 'Good morning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
  ],
  [
    xai,
    'https://api.x.ai',
    {
      choices: [{ message: { role: 'assistant', content: 'Good morning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
  ],
  [
    moonshot,
    'https://api.moonshot.ai',
    {
      choices: [{ message: { role: 'assistant', content: 'Good morning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
  ],
  [
    minimax,
    'https://api.minimax.io',
    {
      choices: [{ message: { role: 'assistant', content: 'Good morning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
  ],
  [
    zhipu,
    'https://api.z.ai/api/paas',
    {
      choices: [{ message: { role: 'assistant', content: 'Good morning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    },
  ],
]) {
  const provider = createProvider({ baseUrl, apiKey: 'contract-only' })
  let request
  globalThis.fetch = async (url, options) => {
    const headers = new Headers(options.headers)
    request = {
      url: String(url),
      method: options.method,
      authorization: headers.get('authorization'),
      key: headers.get('x-api-key'),
      version: headers.get('anthropic-version'),
      body: JSON.parse(options.body),
    }
    return Response.json(response)
  }
  for (const withImage of [false, true]) {
    const events = []
    for await (const event of provider.chat({
      messages: [
        {
          role: 'user',
          content: withImage
            ? [
                { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' },
                { type: 'text', text: 'Hello' },
              ]
            : 'Hello',
        },
      ],
      system: 'Be concise',
      stream: false,
    }))
      events.push(event)
    const target = withImage ? images : cases
    target.push({ name: provider.name, baseUrl, request, response, events })
  }
}
const image = { model: 'example', mediaType: 'image/png' }
const estimates = [
  null,
  {},
  ...[0, 43.5, -1, Infinity, NaN].map((upperBoundTokens) => ({
    estimateImageInputTokens: () => ({ known: true, upperBoundTokens }),
  })),
].map((provider) => ai.estimateImageInputTokens(provider, image))
console.log(JSON.stringify({ access, cases, estimates, images }))
