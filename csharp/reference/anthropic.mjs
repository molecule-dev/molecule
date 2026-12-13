import { createProvider } from '@molecule/api-ai-anthropic'

const endpoint = 'http://127.0.0.1:39999'

const rawToolIds = [
  'toolu_01AbC-9',
  'plan-approval:abc/1',
  'plan-approval:abc?1',
  'call with spaces',
  'id.with.dots:and:colons',
]
let capturedToolIdBody
globalThis.fetch = async (_url, init) => {
  capturedToolIdBody = JSON.parse(init.body)
  return new Response(
    JSON.stringify({
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200 },
  )
}
for await (const _e of createProvider({ baseUrl: endpoint, apiKey: '' }).chat({
  stream: false,
  messages: [
    {
      role: 'assistant',
      content: rawToolIds.map((id) => ({ type: 'tool_use', id, name: 'lookup', input: {} })),
    },
    {
      role: 'user',
      content: rawToolIds.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })),
    },
  ],
})) {
  // drain
}
const toolIds = rawToolIds.map((id, idx) => [
  id,
  capturedToolIdBody.messages[0].content[idx].id,
  capturedToolIdBody.messages[1].content[idx].tool_use_id,
])

let missingKeyError = null
const prevKey = process.env.ANTHROPIC_API_KEY
const prevBase = process.env.ANTHROPIC_BASE_URL
delete process.env.ANTHROPIC_API_KEY
delete process.env.ANTHROPIC_BASE_URL
try {
  createProvider()
} catch (e) {
  missingKeyError = e.message
}
if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey
if (prevBase !== undefined) process.env.ANTHROPIC_BASE_URL = prevBase

const origRandom = Math.random
const origSetTimeout = globalThis.setTimeout
const origClearTimeout = globalThis.clearTimeout
const instantTimers = () => {
  Math.random = () => 0
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (typeof ms === 'number' && ms > 60_500) {
      return origSetTimeout(fn, ms, ...args)
    }
    const handle = { cleared: false, unref() {} }
    queueMicrotask(() => {
      if (!handle.cleared) fn(...args)
    })
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === 'object' && 'cleared' in handle) handle.cleared = true
    else origClearTimeout(handle)
  }
}
const restoreTimers = () => {
  Math.random = origRandom
  globalThis.setTimeout = origSetTimeout
  globalThis.clearTimeout = origClearTimeout
}

function makeChunkedStream(chunks) {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
}

async function runCase({ id, config = { baseUrl: endpoint, apiKey: '' }, options, responses }) {
  const rateLimits = []
  const requests = []
  const provider = createProvider({
    ...config,
    onRateLimit: (evt) => rateLimits.push(evt),
  })
  let idx = 0
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers)
    requests.push({
      url,
      body: JSON.parse(init.body),
      version: headers.get('anthropic-version'),
      requestId: headers.get('x-mol-request-id'),
      auth: headers.has('x-api-key'),
      beta: headers.get('anthropic-beta'),
    })
    const spec = responses[Math.min(idx++, responses.length - 1)]
    if (spec.throw) throw new Error(spec.throw)
    if (spec.nullBody)
      return new Response(null, { status: spec.status ?? 200, headers: spec.headers })
    if (spec.chunks) {
      return new Response(makeChunkedStream(spec.chunks), {
        status: spec.status ?? 200,
        headers: spec.headers,
      })
    }
    return new Response(spec.payload ?? '', {
      status: spec.status ?? 200,
      headers: spec.headers,
    })
  }
  const events = []
  for await (const event of provider.chat(options)) events.push(event)
  return { id, config, options, responses, requests, events, rateLimits }
}

const sse = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n'
const cases = []

// 1-2. Baseline non-streaming & streaming (system folding, cacheControl, tools, toolChoice, extraBody, endUserId)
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
    ? chunks.map(sse).join('')
    : JSON.stringify({
        content: [
          { type: 'text', text: 'Hi' },
          { type: 'tool_use', id: 'a', name: 'lookup', input: { x: 1 }, extraField: 'stripped' },
          { type: 'thinking', thinking: 'hmm' },
        ],
        usage: {
          input_tokens: 2,
          output_tokens: 5,
          output_tokens_details: { thinking_tokens: 3 },
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 1,
          service_tier: 'fast',
          server_tool_use: { web_search_requests: 2 },
        },
      })
  cases.push(
    await runCase({
      id: stream ? 'baseline-stream' : 'baseline-nonstream',
      options,
      responses: [
        {
          status: 200,
          payload,
          headers: {
            'content-type': stream ? 'text/event-stream' : 'application/json',
            'request-id': 'trace',
          },
        },
      ],
    }),
  )
}

// 3. Rich content blocks + tool id sanitization + adaptive thinking with effort + serverTools + named toolChoice
cases.push(
  await runCase({
    id: 'blocks-adaptive-effort-and-streaming-features',
    config: {
      baseUrl: endpoint,
      apiKey: 'sk-test',
      defaultModel: 'claude-custom',
      maxTokens: 2048,
    },
    options: {
      requestId: 'req-rich',
      stream: true,
      temperature: 0.4,
      thinking: { type: 'enabled', budgetTokens: 8000, effort: 'high' },
      tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
      serverTools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }],
      toolChoice: { type: 'tool', name: 'lookup' },
      cacheControl: { type: 'ephemeral' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect these' },
            { type: 'image', mediaType: 'image/png', data: 'iVBOR' },
            { type: 'document', mediaType: 'application/pdf', data: 'JVBER' },
            { type: 'audio', mediaType: 'audio/mp3', data: 'SUQz' },
            { type: 'video', mediaType: 'video/mp4', data: 'AAAA' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'plan-approval:abc/1', name: 'lookup', input: { k: 1 } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'plan-approval:abc/1', content: 'ok' }],
        },
      ],
    },
    responses: [
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'xtrace' },
        chunks: [
          sse({
            type: 'message_start',
            message: {
              id: 'msg_99',
              model: 'claude-custom-2026',
              usage: {
                input_tokens: 10,
                cache_creation_input_tokens: 4,
                cache_read_input_tokens: 0,
                speed: 'standard',
              },
            },
          }),
          // Zero-event chunk -> keep_alive
          sse({ type: 'ping' }),
          // Malformed SSE skipped, thinking block + delta + stop, server_tool_use web_search
          'data: {bad json}\n\n' +
            sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }) +
            sse({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'pondering' },
            }) +
            sse({ type: 'content_block_stop', index: 0 }) +
            // Stray thinking_delta outside thinking block is ignored
            sse({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'ignored' },
            }) +
            sse({
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'server_tool_use', id: 'ws1', name: 'web_search' },
            }) +
            // message_delta with output_tokens: 0 and no reasoning emits NO usage event
            sse({ type: 'message_delta', usage: { output_tokens: 0 } }) +
            // Pending tool left open until EOF -> flushed on EOF
            sse({
              type: 'content_block_start',
              index: 2,
              content_block: { type: 'tool_use', id: 'eof_tool', name: 'lookup' },
            }) +
            sse({
              type: 'content_block_delta',
              index: 2,
              delta: { type: 'input_json_delta', partial_json: '{"eof":true}' },
            }) +
            sse({
              type: 'message_delta',
              usage: {
                output_tokens: 7,
                output_tokens_details: { thinking_tokens: 2 },
              },
            }),
        ],
      },
    ],
  }),
)

// 4. Legacy thinking (budget_tokens) + fast mode -> both beta headers
cases.push(
  await runCase({
    id: 'legacy-thinking-and-fast-beta',
    options: {
      requestId: 'req-beta',
      stream: false,
      temperature: 0.9,
      thinking: { type: 'enabled', budgetTokens: 4000 },
      speed: 'fast',
      messages: [{ role: 'user', content: 'fast think' }],
    },
    responses: [
      {
        status: 200,
        payload: JSON.stringify({
          content: [{ type: 'text', text: 'fast' }],
          usage: { input_tokens: 3, output_tokens: 2, speed: 'fast' },
        }),
      },
    ],
  }),
)

// 5. Status-specific error messages (400 billing, 400 context length, 400 invalid, 401, 500) + non-JSON 200 + null body + mid-stream SSE errors + echoed request_id mismatch
for (const [errId, status, body] of [
  [
    'err-400-billing',
    400,
    JSON.stringify({ error: { message: 'Your credit balance is too low' } }),
  ],
  [
    'err-400-context',
    400,
    JSON.stringify({ error: { message: 'prompt is too long: 210000 tokens' } }),
  ],
  ['err-400-invalid', 400, JSON.stringify({ error: { message: 'bad param foo' } })],
  ['err-401', 401, JSON.stringify({ error: { message: 'invalid x-api-key' } })],
  ['err-500', 500, 'internal error'],
]) {
  cases.push(
    await runCase({
      id: errId,
      options: {
        requestId: 'req-' + errId,
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [{ status, payload: body }],
    }),
  )
}

cases.push(
  await runCase({
    id: 'err-nonjson-200',
    options: {
      requestId: 'req-nonjson',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    },
    responses: [{ status: 200, payload: '<html>waf</html>' }],
  }),
)

cases.push(
  await runCase({
    id: 'err-null-body',
    options: { requestId: 'req-null', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    responses: [{ status: 200, nullBody: true }],
  }),
)

for (const [sseErrId, errType] of [
  ['sse-overloaded', 'overloaded_error'],
  ['sse-ratelimit', 'rate_limit_error'],
  ['sse-generic', 'api_error'],
]) {
  cases.push(
    await runCase({
      id: sseErrId,
      options: {
        requestId: 'req-' + sseErrId,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 200,
          payload:
            sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } }) +
            sse({ type: 'error', error: { type: errType, message: 'boom' } }),
        },
      ],
    }),
  )
}

cases.push(
  await runCase({
    id: 'sse-echoed-request-mismatch',
    options: { requestId: 'req-ours', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    responses: [
      {
        status: 200,
        payload: sse({
          type: 'content_block_delta',
          request_id: 'req-foreign',
          delta: { type: 'text_delta', text: 'foreign' },
        }),
      },
    ],
  }),
)

// 6. Retry loop with Retry-After clamped (>60s), HTTP-date NaN fallback, and 529 recovery
instantTimers()
try {
  cases.push(
    await runCase({
      id: 'retry-429-529-recovery',
      options: {
        requestId: 'req-retry',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 429,
          headers: { 'retry-after': '120' },
          payload: JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }),
        },
        {
          status: 529,
          headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' },
          payload: JSON.stringify({ error: { type: 'overloaded_error', message: 'busy' } }),
        },
        {
          status: 200,
          payload: JSON.stringify({
            content: [{ type: 'text', text: 'recovered' }],
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        },
      ],
    }),
  )
  cases.push(
    await runCase({
      id: 'retry-529-exhausted',
      options: {
        requestId: 'req-exhaust',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 529,
          payload: JSON.stringify({ error: { type: 'overloaded_error', message: 'busy' } }),
        },
      ],
    }),
  )
} finally {
  restoreTimers()
}

console.log(JSON.stringify({ toolIds, missingKeyError, cases }))
