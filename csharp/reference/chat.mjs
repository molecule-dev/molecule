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

const sse = (obj, prefix = 'data: ') => prefix + JSON.stringify(obj) + '\n\n'
const providers = {}
for (const name of ['alibaba', 'deepseek', 'moonshot', 'xai', 'zhipu', 'openai', 'minimax']) {
  providers[name] = await import('@molecule/api-ai-' + name)
}

async function runCase({
  id,
  name,
  config = { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:39999' },
  options,
  responses,
  useSignal = false,
  env = {},
}) {
  const savedEnv = {}
  for (const [k, v] of Object.entries(env)) {
    savedEnv[k] = process.env[k]
    if (v === null) delete process.env[k]
    else process.env[k] = v
  }
  const rateLimits = []
  const providerWaits = []
  const httpErrors = []
  const requests = []
  try {
    const provider = providers[name].createProvider({
      ...config,
      onRateLimit: (evt) => rateLimits.push(evt),
    })
    let idx = 0
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init.headers)
      requests.push({
        url,
        body: JSON.parse(init.body),
        id: headers.get('x-mol-request-id'),
        auth: headers.get('authorization'),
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
    const controller = useSignal ? new AbortController() : null
    const callOptions = {
      ...options,
      ...(controller ? { signal: controller.signal } : {}),
      onProviderWait: (evt) => providerWaits.push(evt),
      onProviderHttpError: (status, detail) => httpErrors.push({ status, detail }),
    }
    const events = []
    for await (const event of provider.chat(callOptions)) events.push(event)
    return {
      id,
      name,
      config,
      options,
      responses,
      useSignal,
      env,
      requests,
      events,
      rateLimits,
      providerWaits,
      httpErrors,
    }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// 1. Baseline 14 samples (all 7 providers x non-streaming & streaming)
const baseline = []
for (const name of ['alibaba', 'deepseek', 'moonshot', 'xai', 'zhipu', 'openai', 'minimax']) {
  const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
  const tool = { id: 'a', type: 'function', function: { name: 'lookup', arguments: '{"x":1}' } }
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
    const payload = stream
      ? [
          { choices: [{ delta: { content: 'Hi' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, ...tool }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          { choices: [], usage },
        ]
          .map((c) => sse(c))
          .join('') + 'data: [DONE]\n\n'
      : JSON.stringify({
          choices: [
            { message: { content: 'Hi', tool_calls: [tool] }, finish_reason: 'tool_calls' },
          ],
          usage,
        })
    baseline.push(
      await runCase({
        id: `baseline-${name}-${stream ? 'stream' : 'nonstream'}`,
        name,
        options,
        responses: [
          {
            status: 200,
            payload,
            headers: {
              'content-type': stream ? 'text/event-stream' : 'application/json',
              'x-request-id': 'trace',
            },
          },
        ],
      }),
    )
  }
}

// 2. DeepSeek image token estimation matrix
const deepseekImageMatrix = []
const dsConfigs = [
  { apiKey: 'k' },
  { apiKey: 'k', baseUrl: 'https://api.deepseek.com', completionsPath: '/chat/completions' },
  { apiKey: 'k', baseUrl: 'https://api.deepseek.com:443', completionsPath: '/v1/chat/completions' },
  { apiKey: 'k', baseUrl: 'https://api.deepseek.com/', completionsPath: '/v1/chat/completions' },
  { apiKey: 'k', baseUrl: 'https://api.deepseek.com:8443' },
  { apiKey: 'k', baseUrl: 'http://api.deepseek.com' },
  {
    apiKey: 'k',
    baseUrl: 'https://api.deepseek.com',
    completionsPath: '/v1/chat/completions?foo=1',
  },
  { apiKey: 'k', baseUrl: 'https://proxy.example.invalid' },
  { apiKey: 'k', modelMap: { 'alias-flash': 'deepseek-flash', 'deepseek-flash': 'other-model' } },
]
const dsImages = [
  { model: 'deepseek-flash', mediaType: 'image/png' },
  { model: 'deepseek-v4-flash-vision-exp', mediaType: 'IMAGE/JPEG' },
  { model: 'deepseek-flash', mediaType: 'image/gif' },
  { model: 'deepseek-flash', mediaType: 'image/webp' },
  { model: 'deepseek-flash', mediaType: 'image/svg+xml' },
  { model: 'deepseek-chat', mediaType: 'image/png' },
  { model: 'alias-flash', mediaType: 'image/png' },
]
for (const config of dsConfigs) {
  const prov = providers.deepseek.createProvider(config)
  for (const img of dsImages) {
    deepseekImageMatrix.push({ config, img, estimate: prov.estimateImageInputTokens(img) })
  }
}

// 3. Constructor & validation error messages
const validationErrors = {}
for (const [key, fn] of [
  [
    'minimax-unknown-m5',
    async () => {
      const p = providers.minimax.createProvider({ apiKey: 'k', baseUrl: 'http://127.0.0.1:39999' })
      for await (const _e of p.chat({
        model: 'minimax-m5',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // noop
      }
    },
  ],
  [
    'moonshot-negative-retries',
    () => providers.moonshot.createProvider({ apiKey: 'k', rateLimitRetries: -1 }),
  ],
  [
    'moonshot-until-aborted-no-signal',
    async () => {
      const p = providers.moonshot.createProvider({
        apiKey: 'k',
        rateLimitRetries: 'until-aborted',
      })
      for await (const _e of p.chat({ messages: [{ role: 'user', content: 'hi' }] })) {
        // noop
      }
    },
  ],
]) {
  try {
    await fn()
  } catch (e) {
    validationErrors[key] = e.message
  }
}

// 4. Rich cases across all 7 providers (chat completions + Responses API + thinking + server tools + retries + quota + errors)
const cases = []

// Rich ContentBlock[] + endUserId + named toolChoice + cacheControl + reasoning_content replay
const richMessages = [
  { role: 'system', content: 'Inline sys' },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Look at this' },
      { type: 'image', mediaType: 'image/png', data: 'iVBOR' },
      { type: 'document', mediaType: 'application/pdf', data: 'JVBER' },
      { type: 'audio', mediaType: 'audio/mp3', data: 'SUQz' },
      { type: 'video', mediaType: 'video/mp4', data: 'AAAA' },
    ],
  },
  {
    role: 'assistant',
    reasoning: 'thought step 1',
    content: [
      { type: 'text', text: 'Calling tool' },
      { type: 'tool_use', id: 'tc1', name: 'lookup', input: { q: 'x' } },
    ],
  },
  {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'tc1', content: { ok: true } },
      { type: 'image', mediaType: 'image/jpeg', data: '/9j/' },
    ],
  },
  { role: 'assistant', content: 'plain assistant reply' },
]

for (const name of ['openai', 'alibaba', 'deepseek', 'minimax', 'moonshot', 'xai', 'zhipu']) {
  cases.push(
    await runCase({
      id: `rich-blocks-${name}`,
      name,
      env: name === 'moonshot' ? { KIMI_REASONING_EFFORT: null } : {},
      config: {
        apiKey: 'fixture',
        baseUrl: 'http://127.0.0.1:39999',
        ...(name !== 'openai' && name !== 'xai'
          ? { completionsPath: '/custom/chat', modelMap: { 'mapped-model': 'upstream-model' } }
          : {}),
      },
      options: {
        requestId: 'req-rich',
        stream: false,
        system: 'Sys prompt',
        model:
          name === 'minimax'
            ? 'minimax-m2'
            : name !== 'openai' && name !== 'xai'
              ? 'mapped-model'
              : undefined,
        endUserId: 'user-hash-1',
        cacheControl: { type: 'ephemeral' },
        tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
        toolChoice: { type: 'tool', name: 'lookup' },
        extraBody: { model: 'ignored', top_p: 0.5 },
        messages: richMessages,
      },
      responses: [
        {
          status: 200,
          payload: JSON.stringify({
            choices: [
              {
                message: { reasoning_content: 'thinking...', content: 'answer' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              prompt_tokens_details: {
                cached_tokens: 30,
                ...(name === 'alibaba' ? { cache_creation_input_tokens: 10 } : {}),
              },
              completion_tokens_details: { reasoning_tokens: 12 },
            },
          }),
        },
      ],
    }),
  )
}

// Provider-specific chat completions features
// Alibaba: thinking enabled + forced toolChoice disables thinking when no thinking
cases.push(
  await runCase({
    id: 'alibaba-thinking-budget',
    name: 'alibaba',
    options: {
      requestId: 'req-ali-think',
      stream: false,
      temperature: 0.7,
      thinking: { type: 'enabled', budgetTokens: 6000 },
      messages: [{ role: 'user', content: 'think' }],
    },
    responses: [
      {
        status: 200,
        payload: JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 50,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 15 },
          },
        }),
      },
    ],
  }),
)

// DeepSeek: thinking + stop (>16 truncated) + deepseek_web_search + prompt_cache_hit/miss + forced toolChoice relaxed
cases.push(
  await runCase({
    id: 'deepseek-thinking-search-stop-cache',
    name: 'deepseek',
    options: {
      requestId: 'req-ds-full',
      stream: false,
      thinking: { type: 'enabled', budgetTokens: 15000 },
      stop: Array.from({ length: 18 }, (_, i) => `STOP_${i}`).concat(['']),
      tools: [{ name: 'lookup', description: 'Look', parameters: { type: 'object' } }],
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      toolChoice: 'required',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'first' },
        { role: 'user', content: 'next' },
      ],
    },
    responses: [
      {
        status: 200,
        payload: JSON.stringify({
          choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 15,
            prompt_cache_hit_tokens: 40,
            prompt_cache_miss_tokens: 60,
            completion_tokens_details: { reasoning_tokens: 8 },
            server_tool_use: { tool_search: 2 },
          },
        }),
      },
    ],
  }),
)

// DeepSeek: web_search dropped when function tools + thinking off; strict completion errors
cases.push(
  await runCase({
    id: 'deepseek-search-dropped-no-thinking',
    name: 'deepseek',
    options: {
      requestId: 'req-ds-drop',
      stream: false,
      tools: [{ name: 'lookup', description: 'Look', parameters: { type: 'object' } }],
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      toolChoice: 'required',
      messages: [{ role: 'user', content: 'hi' }],
    },
    responses: [
      {
        status: 200,
        payload: JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
      },
    ],
  }),
)

for (const [errId, stream, payload] of [
  [
    'deepseek-strict-length',
    false,
    JSON.stringify({ choices: [{ message: { content: 'cut' }, finish_reason: 'length' }] }),
  ],
  [
    'deepseek-strict-bad-tool-json',
    false,
    JSON.stringify({
      choices: [
        {
          message: { tool_calls: [{ id: 't1', function: { name: 'f', arguments: '{bad' } }] },
          finish_reason: 'tool_calls',
        },
      ],
    }),
  ],
  [
    'deepseek-strict-eof-no-finish',
    true,
    sse({ choices: [{ delta: { content: 'partial' } }] }) + 'data: [DONE]\n\n',
  ],
  [
    'deepseek-strict-stream-tool-array-args',
    true,
    sse({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: 't1', function: { name: 'f', arguments: '[1,2]' } }],
          },
        },
      ],
    }) + sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
  ],
]) {
  cases.push(
    await runCase({
      id: errId,
      name: 'deepseek',
      options: { requestId: 'req-' + errId, stream, messages: [{ role: 'user', content: 'hi' }] },
      responses: [{ status: 200, payload }],
    }),
  )
}

// MiniMax: m3 disabled thinking + m3.1 effort thinking
cases.push(
  await runCase({
    id: 'minimax-m3-disabled-and-m31-effort',
    name: 'minimax',
    options: {
      requestId: 'req-mm-m3',
      stream: false,
      model: 'minimax-m3',
      temperature: 0.5,
      messages: [
        { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'iVBOR' }] },
      ],
    },
    responses: [
      {
        status: 200,
        payload: JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
      },
    ],
  }),
)
cases.push(
  await runCase({
    id: 'minimax-m31-effort',
    name: 'minimax',
    options: {
      requestId: 'req-mm-m31',
      stream: false,
      model: 'minimax-m3.1-flash',
      thinking: { type: 'enabled', budgetTokens: 4000, effort: 'medium' },
      messages: [{ role: 'user', content: 'hi' }],
    },
    responses: [
      {
        status: 200,
        payload: JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
      },
    ],
  }),
)

// Moonshot: kimi-k3 effort, kimi-k2.7-code, kimi-k2.5 with KIMI_REASONING_EFFORT
for (const [msId, model, thinking, env] of [
  [
    'moonshot-k3-effort',
    'kimi-k3.1-pro',
    { type: 'enabled', budgetTokens: 5000, effort: 'low' },
    {},
  ],
  ['moonshot-k27-code', 'kimi-k2.7-code', undefined, {}],
  ['moonshot-k25-env-medium', 'kimi-k2.5', undefined, { KIMI_REASONING_EFFORT: 'medium' }],
  ['moonshot-k25-env-disabled', 'kimi-k2.5', undefined, { KIMI_REASONING_EFFORT: 'disabled' }],
]) {
  cases.push(
    await runCase({
      id: msId,
      name: 'moonshot',
      env,
      options: {
        requestId: 'req-' + msId,
        stream: false,
        model,
        ...(thinking ? { thinking } : {}),
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 200,
          payload: JSON.stringify({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }),
        },
      ],
    }),
  )
}

// Zhipu: native serverTools + web_search result metering (non-stream & stream) + supportsServerTools: false
cases.push(
  await runCase({
    id: 'zhipu-server-tools-and-search-result',
    name: 'zhipu',
    options: {
      requestId: 'req-zhipu-ws',
      stream: false,
      thinking: { type: 'enabled', budgetTokens: 4000 },
      serverTools: [{ type: 'web_search', name: 'web_search', search_engine: 'search_pro' }],
      messages: [{ role: 'user', content: 'news' }],
    },
    responses: [
      {
        status: 200,
        payload: JSON.stringify({
          choices: [{ message: { content: 'headline' }, finish_reason: 'stop' }],
          web_search: [{ title: 'News', link: 'https://example.invalid' }],
          usage: { prompt_tokens: 20, completion_tokens: 5 },
        }),
      },
    ],
  }),
)
cases.push(
  await runCase({
    id: 'zhipu-server-tools-disabled',
    name: 'zhipu',
    config: { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:39999', supportsServerTools: false },
    options: {
      requestId: 'req-zhipu-nows',
      stream: true,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      messages: [{ role: 'user', content: 'news' }],
    },
    responses: [
      {
        status: 200,
        payload:
          sse({ choices: [{ delta: { content: 'hi' } }], web_search: [{ title: 't' }] }) +
          sse({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 3 } }) +
          'data: [DONE]\n\n',
      },
    ],
  }),
)

// 5. Responses API across all 5 providers (openai, alibaba, minimax, moonshot, xai)
const responsesReplayHistory = (prefix, model) => [
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Search it' },
      { type: 'image', mediaType: 'image/png', data: 'iVBOR' },
      { type: 'document', mediaType: 'application/pdf', data: 'JVBER' },
    ],
  },
  {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: 'call_prev',
        name: 'lookup',
        input: { q: 'weather' },
        signature:
          prefix +
          JSON.stringify({
            model,
            items: [
              { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 's' }] },
              { type: 'web_search_call', id: 'ws_1', status: 'completed' },
            ],
          }),
      },
      {
        type: 'tool_use',
        id: 'call_other_model',
        name: 'lookup',
        input: { q: 'news' },
        signature:
          prefix +
          JSON.stringify({
            model: 'different-model',
            items: [
              { type: 'reasoning', id: 'rs_drop' },
              { type: 'web_search_call', id: 'ws_keep', status: 'completed' },
            ],
          }),
      },
    ],
  },
  {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'call_prev', content: 'sunny' },
      { type: 'tool_result', tool_use_id: 'call_other_model', content: 'calm' },
    ],
  },
]

const responsesConfigs = [
  ['openai', 'https://api.openai.com', 'gpt-6-luna', 'openai-responses-items:v1:', 'data: '],
  [
    'alibaba',
    'https://dashscope-us.aliyuncs.com/compatible-mode',
    'qwen4-max',
    'alibaba-responses-items:v1:',
    'data:',
  ],
  ['minimax', 'https://api.minimax.io', 'minimax-m4', 'minimax-responses-items:v1:', 'data: '],
  [
    'moonshot',
    'https://api.moonshot.ai',
    'kimi-k3.1-pro',
    'moonshot-responses-items:v1:',
    'data: ',
  ],
  ['xai', 'https://api.x.ai', 'grok-4.7', 'xai-responses-items:v1:', 'data: '],
]

for (const [name, baseUrl, model, prefix, ssePrefix] of responsesConfigs) {
  // Streaming Responses API
  cases.push(
    await runCase({
      id: `responses-stream-${name}`,
      name,
      config: { apiKey: 'fixture', baseUrl },
      options: {
        requestId: `req-resp-${name}`,
        stream: true,
        model,
        system: 'Be concise',
        temperature: 0.3,
        endUserId: 'eu-1',
        thinking: { type: 'enabled', budgetTokens: 4000, effort: 'high' },
        extraBody: { metadata: { custom: 'v1' }, top_p: 0.9 },
        tools: [{ name: 'lookup', description: 'Look', parameters: { type: 'object' } }],
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        toolChoice: 'required',
        messages: responsesReplayHistory(prefix, model),
      },
      responses: [
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'x-request-id': `trace-${name}` },
          chunks: [
            sse(
              {
                type: 'response.created',
                response: {
                  id: `resp_${name}`,
                  model: `${model}-snap`,
                  ...(name === 'minimax'
                    ? { metadata: { mol_request_id: `req-resp-${name}` } }
                    : {}),
                },
              },
              ssePrefix,
            ),
            // Zero-event lifecycle -> keep_alive
            sse({ type: 'response.in_progress' }, ssePrefix),
            sse({ type: 'response.reasoning_text.delta', delta: 'think-rt' }, ssePrefix) +
              sse({ type: 'response.reasoning_summary_text.delta', delta: 'think-st' }, ssePrefix) +
              sse(
                { type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_new' } },
                ssePrefix,
              ) +
              sse(
                {
                  type: 'response.output_item.added',
                  item: { type: 'web_search_call', id: 'ws_new' },
                },
                ssePrefix,
              ) +
              sse(
                {
                  type: 'response.output_item.done',
                  item: { type: 'web_search_call', id: 'ws_new', status: 'completed' },
                },
                ssePrefix,
              ) +
              sse(
                {
                  type: 'response.output_item.added',
                  item: { type: 'function_call', id: 'fc_1', call_id: 'c_1', name: 'lookup' },
                },
                ssePrefix,
              ) +
              sse(
                { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"a":' },
                ssePrefix,
              ) +
              sse(
                { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '1}' },
                ssePrefix,
              ) +
              sse(
                {
                  type: 'response.output_item.done',
                  item: {
                    type: 'function_call',
                    id: 'fc_1',
                    call_id: 'c_1',
                    name: 'lookup',
                    arguments: '{"a":1}',
                  },
                },
                ssePrefix,
              ) +
              sse({ type: 'response.output_text.delta', delta: 'Done!' }, ssePrefix) +
              sse(
                {
                  type: 'response.completed',
                  response: {
                    id: `resp_${name}`,
                    model: `${model}-snap`,
                    usage: {
                      input_tokens: 100,
                      output_tokens: 30,
                      input_tokens_details: { cached_tokens: 20, cache_write_tokens: 10 },
                      output_tokens_details: { reasoning_tokens: 12 },
                      ...(name === 'xai'
                        ? { server_side_tool_usage_details: { web_search_calls: 2 } }
                        : {}),
                    },
                    ...(name === 'alibaba'
                      ? { tool_usage: { web_search: { num_requests: 3 } } }
                      : {}),
                  },
                },
                ssePrefix,
              ),
          ],
        },
      ],
    }),
  )

  // Non-streaming Responses API
  cases.push(
    await runCase({
      id: `responses-nonstream-${name}`,
      name,
      config: { apiKey: 'fixture', baseUrl },
      options: {
        requestId: `req-resp-ns-${name}`,
        stream: false,
        model,
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 200,
          payload: JSON.stringify({
            output: [
              {
                type: 'reasoning',
                id: 'rs_ns',
                summary: [{ type: 'summary_text', text: 'sum' }],
                content: [{ type: 'reasoning_text', text: 'rt' }],
              },
              { type: 'web_search_call', id: 'ws_ns' },
              { type: 'function_call', call_id: 'c_ns', name: 'lookup', arguments: '{"ok":1}' },
              { type: 'message', content: [{ type: 'output_text', text: 'reply' }] },
            ],
            usage: {
              input_tokens: 40,
              output_tokens: 10,
              input_tokens_details: { cached_tokens: 5 },
              output_tokens_details: { reasoning_tokens: 4 },
              ...(name === 'xai'
                ? { server_side_tool_usage_details: { web_search_calls: 1 } }
                : {}),
            },
          }),
        },
      ],
    }),
  )
}

// Responses API error events (failed, truncated EOF without completed, MiniMax mol_request_id mismatch)
cases.push(
  await runCase({
    id: 'responses-failed-event',
    name: 'openai',
    config: { apiKey: 'fixture', baseUrl: 'https://api.openai.com' },
    options: { requestId: 'req-rf', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    responses: [
      {
        status: 200,
        payload: sse({
          type: 'response.failed',
          response: { error: { code: 'rate_limit', message: 'slow' } },
        }),
      },
    ],
  }),
)
cases.push(
  await runCase({
    id: 'responses-truncated-eof',
    name: 'openai',
    config: { apiKey: 'fixture', baseUrl: 'https://api.openai.com' },
    options: { requestId: 'req-trunc', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    responses: [
      {
        status: 200,
        payload: sse({ type: 'response.output_text.delta', delta: 'half' }),
      },
    ],
  }),
)
cases.push(
  await runCase({
    id: 'responses-minimax-mol-request-mismatch',
    name: 'minimax',
    config: { apiKey: 'fixture', baseUrl: 'https://api.minimax.io' },
    options: {
      requestId: 'req-mine',
      stream: true,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      messages: [{ role: 'user', content: 'hi' }],
    },
    responses: [
      {
        status: 200,
        payload: sse({
          type: 'response.created',
          response: { id: 'r1', metadata: { mol_request_id: 'req-someone-else' } },
        }),
      },
    ],
  }),
)

// 6. Streaming edge cases: split id/name tool deltas, keep_alive, malformed SSE, mid-stream error, echoed identity mismatch, x-ds-trace-id
cases.push(
  await runCase({
    id: 'stream-split-tool-deltas-and-keepalive',
    name: 'openai',
    options: {
      requestId: 'req-split',
      stream: true,
      endUserId: 'u1',
      messages: [{ role: 'user', content: 'hi' }],
    },
    responses: [
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'request-id': 'req-trace-1' },
        chunks: [
          ': keepalive\n\n',
          'data: {broken}\n\n' +
            sse({
              id: 'cmpl_1',
              model: 'gpt-6-luna-snap',
              choices: [{ delta: { reasoning_content: 'r1' } }],
            }) +
            sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_split' }] } }] }) +
            sse({
              choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'lookup' } }] } }],
            }) +
            sse({
              choices: [
                { delta: { tool_calls: [{ index: 0, function: { arguments: '{"k":' } }] } },
              ],
            }) +
            sse({
              choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '2}' } }] } }],
            }) +
            sse({
              choices: [],
              usage: {
                prompt_tokens: 12,
                completion_tokens: 4,
                prompt_tokens_details: { cached_tokens: 2 },
              },
            }) +
            'data: [DONE]\n\n',
        ],
      },
    ],
  }),
)

cases.push(
  await runCase({
    id: 'stream-echoed-user-mismatch',
    name: 'alibaba',
    options: {
      requestId: 'req-eu',
      stream: true,
      endUserId: 'u-ours',
      messages: [{ role: 'user', content: 'hi' }],
    },
    responses: [
      {
        status: 200,
        payload: sse({ user: 'u-foreign', choices: [{ delta: { content: 'stolen' } }] }),
      },
    ],
  }),
)

cases.push(
  await runCase({
    id: 'stream-midstream-error-deepseek',
    name: 'deepseek',
    options: { requestId: 'req-ds-err', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    responses: [
      {
        status: 200,
        headers: { 'x-ds-trace-id': 'ds-trace-99' },
        payload: sse({ error: { code: '402', message: 'insufficient balance' } }),
      },
    ],
  }),
)

// 7. Retries, quota fast-fail, DeepSeek 402 waitForCredit + onProviderWait + onProviderHttpError, xAI flat error & image rejection
instantTimers()
try {
  // OpenAI quota fast-fail on api.openai.com (0 retries!)
  cases.push(
    await runCase({
      id: 'quota-openai-fastfail',
      name: 'openai',
      config: { apiKey: 'fixture', baseUrl: 'https://api.openai.com', api: 'chat-completions' },
      options: {
        requestId: 'req-q-oai',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 429,
          payload: JSON.stringify({
            error: { code: 'insufficient_quota', message: 'out of quota' },
          }),
        },
      ],
    }),
  )
  // Alibaba BudgetLimitExceeded fast-fail
  cases.push(
    await runCase({
      id: 'quota-alibaba-fastfail',
      name: 'alibaba',
      options: {
        requestId: 'req-q-ali',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 429,
          payload: JSON.stringify({
            error: { type: 'BudgetLimitExceeded', message: 'budget exceeded' },
          }),
        },
      ],
    }),
  )
  // Moonshot exceeded_current_quota_error fast-fail (bounded) vs retry ('until-aborted')
  cases.push(
    await runCase({
      id: 'quota-moonshot-fastfail',
      name: 'moonshot',
      options: {
        requestId: 'req-q-ms',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 429,
          payload: JSON.stringify({
            error: { type: 'exceeded_current_quota_error', message: 'recharge' },
          }),
        },
      ],
    }),
  )
  cases.push(
    await runCase({
      id: 'quota-moonshot-until-aborted-recovers',
      name: 'moonshot',
      config: {
        apiKey: 'fixture',
        baseUrl: 'http://127.0.0.1:39999',
        rateLimitRetries: 'until-aborted',
      },
      useSignal: true,
      options: {
        requestId: 'req-q-ms-ua',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 429,
          payload: JSON.stringify({
            error: { type: 'exceeded_current_quota_error', message: 'recharge' },
          }),
        },
        {
          status: 200,
          payload: JSON.stringify({
            choices: [{ message: { content: 'recharged' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        },
      ],
    }),
  )
  // Zhipu 1113 fast-fail
  cases.push(
    await runCase({
      id: 'quota-zhipu-fastfail',
      name: 'zhipu',
      options: {
        requestId: 'req-q-zp',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 429,
          payload: JSON.stringify({ error: { code: '1113', message: 'insufficient balance' } }),
        },
      ],
    }),
  )
  // DeepSeek 402 waitForCredit recovery + onProviderWait
  cases.push(
    await runCase({
      id: 'deepseek-402-wait-for-credit',
      name: 'deepseek',
      config: { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:39999', waitForCredit: true },
      useSignal: true,
      options: {
        requestId: 'req-ds-402',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        { status: 402, payload: JSON.stringify({ error: { message: 'Insufficient Balance' } }) },
        {
          status: 200,
          payload: JSON.stringify({
            choices: [{ message: { content: 'topped up' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        },
      ],
    }),
  )
  // DeepSeek 402 without waitForCredit -> fails immediately + invokes onProviderHttpError
  cases.push(
    await runCase({
      id: 'deepseek-402-immediate-fail',
      name: 'deepseek',
      options: {
        requestId: 'req-ds-402-fail',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        { status: 402, payload: JSON.stringify({ error: { message: 'Insufficient Balance' } }) },
      ],
    }),
  )
  // Retry-After clamping (120 -> 60000) + HTTP-date NaN fallback (2000) + 200 recovery
  cases.push(
    await runCase({
      id: 'retry-after-clamp-and-nan-fallback',
      name: 'xai',
      options: {
        requestId: 'req-xai-rl',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 429,
          headers: { 'retry-after': '120' },
          payload: JSON.stringify({ code: 'rate_limit', error: 'too fast' }),
        },
        {
          status: 503,
          headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' },
          payload: 'busy',
        },
        {
          status: 200,
          payload: JSON.stringify({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 5,
              completion_tokens: 3,
              completion_tokens_details: { reasoning_tokens: 2 },
            },
          }),
        },
      ],
    }),
  )
  // xAI 400 invalid_image flat error + OpenAI/Alibaba context length + 401 + non-JSON 200
  cases.push(
    await runCase({
      id: 'xai-400-invalid-image',
      name: 'xai',
      options: {
        requestId: 'req-xai-img',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 400,
          payload: JSON.stringify({ code: 'invalid_image', error: 'image dimensions too small' }),
        },
      ],
    }),
  )
  cases.push(
    await runCase({
      id: 'alibaba-400-context-length',
      name: 'alibaba',
      options: {
        requestId: 'req-ali-ctx',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 400,
          payload: JSON.stringify({
            error: { message: 'Range of input length should be [1, 129024]' },
          }),
        },
      ],
    }),
  )
  cases.push(
    await runCase({
      id: 'openai-400-context-length',
      name: 'openai',
      options: {
        requestId: 'req-oai-ctx',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 400,
          payload: JSON.stringify({ error: { message: 'maximum context length exceeded' } }),
        },
      ],
    }),
  )
  cases.push(
    await runCase({
      id: 'minimax-nonjson-200',
      name: 'minimax',
      options: {
        requestId: 'req-mm-nj',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [{ status: 200, payload: '<html>proxy</html>' }],
    }),
  )
} finally {
  restoreTimers()
}

// Custom-host serverTools drop (alibaba/minimax/moonshot/xai stay on chat/completions and drop serverTools) + toolChoice 'none' omitted
for (const name of ['alibaba', 'minimax', 'moonshot', 'xai']) {
  cases.push(
    await runCase({
      id: `custom-host-drops-server-tools-${name}`,
      name,
      config: { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:39999' },
      options: {
        requestId: `req-drop-${name}`,
        stream: false,
        tools: [{ name: 'lookup', description: 'Look', parameters: { type: 'object' } }],
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        toolChoice: 'none',
        messages: [{ role: 'user', content: 'hi' }],
      },
      responses: [
        {
          status: 200,
          payload: JSON.stringify({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }),
        },
      ],
    }),
  )
}

console.log(JSON.stringify({ baseline, deepseekImageMatrix, validationErrors, cases }))
