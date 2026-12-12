import * as openai from '@molecule/api-ai-openai'
import * as anthropic from '@molecule/api-ai-anthropic'
import * as xai from '@molecule/api-ai-xai'
import * as alibaba from '@molecule/api-ai-alibaba'
import * as deepseek from '@molecule/api-ai-deepseek'
import * as moonshot from '@molecule/api-ai-moonshot'
import * as zhipu from '@molecule/api-ai-zhipu'
import * as minimax from '@molecule/api-ai-minimax'
import * as google from '@molecule/api-ai-google'
import * as local from '@molecule/api-ai-local'

const mods = {
  openai,
  anthropic,
  xai,
  alibaba,
  deepseek,
  moonshot,
  zhipu,
  minimax,
  google,
  local,
}

const traces = {}
const toolDef = {
  name: 'lookup',
  description: 'Look up a value',
  parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
}

async function runCase(vendor, config, params, replies) {
  const calls = []
  const trace = { config, params, replies, calls }
  globalThis.fetch = async (url, init) => {
    const [status, body, extraHeaders = {}] = replies[calls.length]
    const rawBody = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    const headers = Object.fromEntries(
      Array.from(new Headers(init.headers).entries()).map(([k, v]) => [k.toLowerCase(), v]),
    )
    calls.push({ url, method: init.method, headers, body: rawBody })
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    const isSse = typeof body === 'string' && body.includes('data:')
    return new Response(payload, {
      status,
      statusText: 'test',
      headers: {
        'content-type': isSse ? 'text/event-stream' : 'application/json',
        'retry-after': '0',
        ...extraHeaders,
      },
    })
  }
  try {
    const provider = mods[vendor].createProvider(config)
    const events = []
    for await (const evt of provider.chat(params)) events.push(evt)
    trace.events = events
  } catch (err) {
    trace.error = err.message
  }
  ;(traces[vendor] ??= []).push(trace)
}

const chatNonStream = [
  200,
  {
    id: 'chatcmpl-1',
    model: 'test-model',
    choices: [
      {
        message: {
          reasoning_content: 'step 1',
          content: 'hello world',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'lookup', arguments: '{"q":"a"}' },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 10 },
  },
  { 'x-request-id': 'trace-1' },
]

const chatSse = [
  200,
  [
    'data: {"id":"chatcmpl-2","model":"test-model","choices":[{"delta":{"reasoning_content":"think"}}]}\n\n',
    'data: {"id":"chatcmpl-2","model":"test-model","choices":[{"delta":{"content":"hi "}}]}\n\n',
    'data: {"id":"chatcmpl-2","model":"test-model","choices":[{"delta":{"content":"there"}}]}\n\n',
    'data: {"id":"chatcmpl-2","model":"test-model","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_2","function":{"name":"lookup","arguments":"{\\"q\\":"}}]}}]}\n\n',
    'data: {"id":"chatcmpl-2","model":"test-model","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ok\\"}"}}]}}]}\n\n',
    'data: {"id":"chatcmpl-2","model":"test-model","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":7}}\n\n',
    'data: [DONE]\n\n',
  ].join(''),
  { 'x-request-id': 'trace-2' },
]

const responsesSse = [
  200,
  [
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"resp-model"}}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"from responses"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"resp-model","usage":{"input_tokens":15,"output_tokens":5}}}\n\n',
  ].join(''),
  { 'x-request-id': 'trace-r1' },
]

const baseReq = {
  requestId: 'req-fixed-1',
  system: 'Be concise',
  messages: [{ role: 'user', content: 'Hello' }],
  tools: [toolDef],
  temperature: 0.2,
  maxTokens: 256,
}

// 1. OpenAI-compatible vendors
for (const vendor of ['openai', 'xai', 'alibaba', 'deepseek', 'moonshot', 'zhipu', 'minimax']) {
  const cfg = { apiKey: 'test-key', baseUrl: `https://${vendor}.example.test` }
  await runCase(vendor, { apiKey: '' }, baseReq, [])
  await runCase(vendor, cfg, { ...baseReq, stream: false }, [chatNonStream])
  await runCase(vendor, cfg, { ...baseReq, stream: true }, [chatSse])
  await runCase(vendor, cfg, { ...baseReq, stream: false, thinking: { effort: 'high' } }, [
    chatNonStream,
  ])
  await runCase(vendor, cfg, { ...baseReq, stream: false }, [
    [400, { error: { message: 'maximum context length exceeded' } }],
  ])
  await runCase(vendor, cfg, { ...baseReq, stream: false }, [
    [400, { error: { message: 'bad parameter foo' } }],
  ])
  await runCase(vendor, cfg, { ...baseReq, stream: false }, [[401, { error: { message: 'bad' } }]])
  await runCase(vendor, cfg, { ...baseReq, stream: false }, [
    [429, { error: { message: 'slow down' } }],
    chatNonStream,
  ])
}

// Responses API on official hosts (openai default, xai/alibaba/moonshot/minimax with serverTools)
await runCase('openai', { apiKey: 'test-key' }, { ...baseReq, stream: true }, [responsesSse])
for (const vendor of ['xai', 'alibaba', 'moonshot', 'minimax']) {
  await runCase(
    vendor,
    { apiKey: 'test-key' },
    { ...baseReq, stream: true, serverTools: [{ type: 'web_search' }] },
    [responsesSse],
  )
}

// DeepSeek image token estimator
traces.deepseekImageTokens = [
  [
    'deepseek-flash',
    'https://api.deepseek.com',
    { model: 'deepseek-flash', mediaType: 'image/png' },
  ],
  ['deepseek-chat', 'https://api.deepseek.com', { model: 'deepseek-chat', mediaType: 'image/png' }],
  [
    'deepseek-flash',
    'https://custom.example.test',
    { model: 'deepseek-flash', mediaType: 'image/png' },
  ],
  [
    'deepseek-flash',
    'https://api.deepseek.com',
    { model: 'deepseek-flash', mediaType: 'application/pdf' },
  ],
].map(([model, baseUrl, image]) => {
  const p = deepseek.createProvider({ apiKey: 'test-key', baseUrl, defaultModel: model })
  return { model, baseUrl, image, result: p.estimateImageInputTokens(image) }
})

// 2. Local (keyless + 404 friendly message)
await runCase('local', { baseUrl: 'http://localhost:11434/v1' }, { ...baseReq, stream: false }, [
  chatNonStream,
])
await runCase('local', { baseUrl: 'http://localhost:11434/v1' }, { ...baseReq, stream: true }, [
  chatSse,
])
await runCase('local', { baseUrl: 'http://localhost:11434/v1' }, { ...baseReq, stream: false }, [
  [404, { error: { message: 'model not found' } }],
])

// 3. Anthropic
const anthNonStream = [
  200,
  {
    id: 'msg_1',
    model: 'claude-opus-5-5',
    content: [
      { type: 'thinking', thinking: 'plan' },
      { type: 'text', text: 'answer' },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'hi' } },
    ],
    usage: { input_tokens: 30, output_tokens: 12, cache_read_input_tokens: 5 },
  },
  { 'request-id': 'anth-trace-1' },
]
const anthSse = [
  200,
  [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_2","name":"lookup","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"z\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":8}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join(''),
  { 'request-id': 'anth-trace-2' },
]
await runCase('anthropic', { apiKey: '' }, baseReq, [])
await runCase(
  'anthropic',
  { apiKey: 'test-key', baseUrl: 'https://anth.example.test' },
  { ...baseReq, stream: false, cacheControl: true },
  [anthNonStream],
)
await runCase(
  'anthropic',
  { apiKey: 'test-key', baseUrl: 'https://anth.example.test' },
  { ...baseReq, stream: true, thinking: { effort: 'high' }, speed: 'fast' },
  [anthSse],
)
await runCase(
  'anthropic',
  { apiKey: 'test-key', baseUrl: 'https://anth.example.test' },
  { ...baseReq, stream: false, thinking: { budgetTokens: 2048 } },
  [anthNonStream],
)
await runCase(
  'anthropic',
  { apiKey: 'test-key', baseUrl: 'https://anth.example.test' },
  { ...baseReq, stream: false },
  [[400, { error: { message: 'Your credit balance is too low' } }]],
)

// 4. Google Gemini
const googleNonStream = [
  200,
  {
    responseId: 'gem_1',
    modelVersion: 'gemini-4-hydrogen',
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: 'reasoning' },
            { text: 'hello gemini' },
            { functionCall: { name: 'lookup', args: { q: 'g' } }, thoughtSignature: 'sig-1' },
          ],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 25,
      candidatesTokenCount: 9,
      cachedContentTokenCount: 5,
      thoughtsTokenCount: 4,
    },
  },
  { 'x-request-id': 'gem-trace-1' },
]
const googleSse = [
  200,
  [
    'data: {"responseId":"gem_2","modelVersion":"gemini-4-hydrogen","candidates":[{"content":{"parts":[{"text":"part1"}]}}]}\n\n',
    'data: {"candidates":[{"content":{"parts":[{"text":"part2"}]}}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":4}}\n\n',
  ].join(''),
  { 'x-request-id': 'gem-trace-2' },
]
await runCase('google', { apiKey: '' }, baseReq, [])
await runCase(
  'google',
  { apiKey: 'test-key', baseUrl: 'https://gem.example.test' },
  {
    ...baseReq,
    stream: false,
    thinking: { effort: 'high' },
    serverTools: [{ type: 'google_search' }],
  },
  [googleNonStream],
)
await runCase(
  'google',
  { apiKey: 'test-key', baseUrl: 'https://gem.example.test' },
  { ...baseReq, stream: true },
  [googleSse],
)
await runCase(
  'google',
  { apiKey: 'test-key', baseUrl: 'https://gem.example.test' },
  { ...baseReq, stream: false },
  [[429, { error: { message: 'quota' } }], googleNonStream],
)

console.log(JSON.stringify(traces))
