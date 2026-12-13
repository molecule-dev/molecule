import { createProvider as createOpenAI } from '@molecule/api-ai-openai'
import { createProvider as createGoogle } from '@molecule/api-ai-google'
import { createProvider as createDeepSeek } from '@molecule/api-ai-deepseek'
import { createProvider as createXAI } from '@molecule/api-ai-xai'
import { createProvider as createAlibaba } from '@molecule/api-ai-alibaba'
import { createProvider as createMiniMax } from '@molecule/api-ai-minimax'
import { createProvider as createMoonshot } from '@molecule/api-ai-moonshot'
import { createProvider as createZhipu } from '@molecule/api-ai-zhipu'
import { createProvider as createLocal } from '@molecule/api-ai-local'

const realSetTimeout = globalThis.setTimeout
const realRandom = Math.random

const sse = (frames) =>
  frames.map((f) => 'data: ' + (typeof f === 'string' ? f : JSON.stringify(f)) + '\n\n').join('')
const namedSse = (frames) =>
  frames.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')

const commonMessages = [
  { role: 'system', content: [{ type: 'text', text: 'sys-extra' }] },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'hello' },
      { type: 'image', mediaType: 'image/png', data: 'AQID' },
    ],
  },
  {
    role: 'assistant',
    reasoning: 'prior thought',
    content: [
      { type: 'text', text: 'checking' },
      { type: 'tool_use', id: 'call_1', name: 'lookup', input: { id: 7 } },
    ],
  },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'found' }] },
]
const commonTools = [
  {
    name: 'lookup',
    description: 'Find item',
    parameters: { type: 'object', properties: { id: { type: 'number' } } },
  },
]

const chatNonStreamJson = (extra = {}) => ({
  id: 'cmpl-1',
  model: 'returned-model',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        reasoning_content: 'thought text',
        content: 'hello world',
        tool_calls: [
          { id: 'tc_1', type: 'function', function: { name: 'lookup', arguments: '{"id":9}' } },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: {
    prompt_tokens: 100,
    completion_tokens: 40,
    prompt_tokens_details: { cached_tokens: 20 },
    completion_tokens_details: { reasoning_tokens: 15 },
  },
  ...extra,
})

const chatStreamSse = (usageExtra = {}) =>
  sse([
    {
      id: 'cmpl-s1',
      model: 'stream-model',
      choices: [{ index: 0, delta: { reasoning_content: 'think1' }, finish_reason: null }],
    },
    {
      id: 'cmpl-s1',
      model: 'stream-model',
      choices: [{ index: 0, delta: { content: 'hi ' }, finish_reason: null }],
    },
    {
      id: 'cmpl-s1',
      model: 'stream-model',
      choices: [{ index: 0, delta: { content: 'there' }, finish_reason: null }],
    },
    {
      id: 'cmpl-s1',
      model: 'stream-model',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'tc_s1', function: { name: 'lookup', arguments: '{"id":' } },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'cmpl-s1',
      model: 'stream-model',
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '5}' } }] },
          finish_reason: 'tool_calls',
        },
      ],
    },
    {
      id: 'cmpl-s1',
      model: 'stream-model',
      choices: [],
      usage: {
        prompt_tokens: 80,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 10 },
        completion_tokens_details: { reasoning_tokens: 5 },
        ...usageExtra,
      },
    },
    '[DONE]',
  ])

const responsesNonStreamJson = () => ({
  id: 'resp_1',
  model: 'resp-model',
  output: [
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'ponder' }] },
    { type: 'message', content: [{ type: 'output_text', text: 'resp answer' }] },
    { type: 'function_call', call_id: 'fc_1', name: 'lookup', arguments: '{"id":3}' },
  ],
  usage: {
    input_tokens: 60,
    output_tokens: 25,
    input_tokens_details: { cached_tokens: 12 },
    output_tokens_details: { reasoning_tokens: 7 },
  },
})

const responsesStreamSse = () =>
  namedSse([
    [
      'response.created',
      { type: 'response.created', response: { id: 'resp_s1', model: 'resp-stream-model' } },
    ],
    [
      'response.reasoning_summary_text.delta',
      { type: 'response.reasoning_summary_text.delta', delta: 'step1' },
    ],
    ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'hello ' }],
    ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'world' }],
    [
      'response.output_item.added',
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { type: 'function_call', call_id: 'fc_s1', name: 'lookup' },
      },
    ],
    [
      'response.function_call_arguments.delta',
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"id":8}' },
    ],
    [
      'response.output_item.done',
      {
        type: 'response.output_item.done',
        output_index: 1,
        item: { type: 'function_call', call_id: 'fc_s1', name: 'lookup', arguments: '{"id":8}' },
      },
    ],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: {
          id: 'resp_s1',
          model: 'resp-stream-model',
          usage: {
            input_tokens: 50,
            output_tokens: 20,
            input_tokens_details: { cached_tokens: 10 },
            output_tokens_details: { reasoning_tokens: 4 },
          },
        },
      },
    ],
  ])

const runChat = async (factory, params, replies) => {
  const requests = []
  const delays = []
  const notices = []
  const queue = [...replies]
  Math.random = () => 0
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (typeof ms === 'number' && ms >= 40000) {
      const t = realSetTimeout(cb, ms, ...args)
      if (t && typeof t.unref === 'function') t.unref()
      return t
    }
    if (typeof ms === 'number' && ms > 0) delays.push(ms)
    return realSetTimeout(cb, 0, ...args)
  }
  globalThis.fetch = async (url, init = {}) => {
    requests.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : null,
      redirect: init.redirect ?? null,
    })
    const rep = queue.shift()
    if (!rep) throw new Error('No mock reply')
    if (rep.transportError) throw new Error('network down')
    return new Response(rep.raw ?? JSON.stringify(rep.json), {
      status: rep.status ?? 200,
      headers: rep.headers ?? { 'content-type': 'application/json' },
    })
  }
  try {
    const provider = factory((n) => notices.push(n))
    const events = []
    for await (const ev of provider.chat(params)) events.push(ev)
    return { ok: true, name: provider.name, events, requests, delays, notices }
  } catch (e) {
    return { ok: false, message: e.message, requests, delays, notices }
  } finally {
    globalThis.setTimeout = realSetTimeout
    Math.random = realRandom
  }
}

const catchCtor = (fn) => {
  try {
    fn()
    return { ok: true }
  } catch (e) {
    return { ok: false, message: e.message }
  }
}

const out = {}

// 1. ai-openai
{
  const cases = {}
  cases.missingKey = catchCtor(() => createOpenAI({ apiKey: '' }))
  cases.chatNonStream = await runChat(
    (onRateLimit) => createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://oa.invalid', onRateLimit }),
    {
      requestId: 'req-oa-1',
      model: 'gpt-6-luna',
      stream: false,
      system: 'be brief',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      temperature: 0.3,
      thinking: { effort: 'medium' },
      endUserId: 'u-1',
    },
    [{ status: 200, headers: { 'x-request-id': 'tr-oa-1' }, json: chatNonStreamJson() }],
  )
  cases.chatStream = await runChat(
    (onRateLimit) => createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://oa.invalid', onRateLimit }),
    {
      requestId: 'req-oa-2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: commonTools,
      toolChoice: { type: 'tool', name: 'lookup' },
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-oa-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse(),
      },
    ],
  )
  cases.responsesNonStream = await runChat(
    (onRateLimit) =>
      createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://api.openai.com', onRateLimit }),
    {
      requestId: 'req-oa-3',
      stream: false,
      system: 'sys prompt',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      thinking: { effort: 'high' },
      endUserId: 'u-2',
    },
    [{ status: 200, json: responsesNonStreamJson() }],
  )
  cases.responsesStream = await runChat(
    (onRateLimit) =>
      createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://api.openai.com', onRateLimit }),
    {
      requestId: 'req-oa-4',
      stream: true,
      messages: [{ role: 'user', content: 'stream resp' }],
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-oa-4', 'content-type': 'text/event-stream' },
        raw: responsesStreamSse(),
      },
    ],
  )
  cases.retry429 = await runChat(
    (onRateLimit) => createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://oa.invalid', onRateLimit }),
    { requestId: 'req-oa-5', stream: false, messages: [{ role: 'user', content: 'retry' }] },
    [
      {
        status: 429,
        headers: { 'retry-after': '1' },
        json: { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
      },
      { status: 200, json: chatNonStreamJson() },
    ],
  )
  cases.quota429 = await runChat(
    (onRateLimit) =>
      createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://api.openai.com', onRateLimit }),
    { requestId: 'req-oa-6', stream: false, messages: [{ role: 'user', content: 'quota' }] },
    [{ status: 429, json: { error: { code: 'insufficient_quota', message: 'out of credits' } } }],
  )
  cases.err400Context = await runChat(
    (onRateLimit) => createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://oa.invalid', onRateLimit }),
    { requestId: 'req-oa-7', stream: false, messages: [{ role: 'user', content: 'long' }] },
    [{ status: 400, json: { error: { message: 'maximum context length exceeded' } } }],
  )
  cases.transportErr = await runChat(
    (onRateLimit) => createOpenAI({ apiKey: 'oa-key', baseUrl: 'https://oa.invalid', onRateLimit }),
    { requestId: 'req-oa-8', stream: false, messages: [{ role: 'user', content: 'net' }] },
    [{ transportError: true }],
  )
  out.openai = cases
}

// 2. ai-google
{
  const cases = {}
  cases.missingKey = catchCtor(() => createGoogle({ apiKey: '' }))
  const googleMessages = [
    { role: 'system', content: [{ type: 'text', text: 'extra-sys' }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', mediaType: 'image/png', data: 'AQID' },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'c1', name: 'lookup', input: { id: 1 }, signature: 'YWJjZA==' },
        {
          type: 'tool_use',
          id: 'c2',
          name: 'lookup',
          input: { id: 2 },
          signature: 'not valid sig!',
        },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
  ]
  const googleNonStreamResp = {
    candidates: [
      {
        content: {
          parts: [
            { text: 'deep thought', thought: true },
            { text: 'answer text' },
            { toolCall: { toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['q1', 'q2'] } } },
            { functionCall: { name: 'lookup', args: { id: 4 } }, thoughtSignature: 'c2ln' },
          ],
        },
        groundingMetadata: { webSearchQueries: ['q1'] },
      },
    ],
    usageMetadata: {
      promptTokenCount: 100,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 12,
      cachedContentTokenCount: 25,
    },
  }
  const googleStreamSse = sse([
    {
      modelVersion: 'gemini-4-hydrogen-001',
      responseId: 'gresp-1',
      candidates: [{ content: { parts: [{ text: 'think ', thought: true }, { text: 'hello' }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
    },
    {
      candidates: [
        {
          content: {
            parts: [
              { functionCall: { name: 'lookup', args: { id: 9 } }, thoughtSignature: 'c2lnMg==' },
            ],
          },
          groundingMetadata: { webSearchQueries: ['search1'] },
        },
      ],
      usageMetadata: {
        promptTokenCount: 50,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 5,
        cachedContentTokenCount: 10,
      },
    },
  ])

  cases.nonStream = await runChat(
    (onRateLimit) =>
      createGoogle({ apiKey: 'g-key', baseUrl: 'https://google.invalid/v1beta/', onRateLimit }),
    {
      requestId: 'req-g-1',
      model: 'gemini-4-hydrogen',
      stream: false,
      system: 'be helpful',
      messages: googleMessages,
      tools: commonTools,
      toolChoice: { type: 'tool', name: 'lookup' },
      serverTools: [{ type: 'google_search' }],
      temperature: 0.4,
      maxTokens: 1024,
      thinking: { effort: 'high' },
    },
    [{ status: 200, json: googleNonStreamResp }],
  )
  cases.stream = await runChat(
    (onRateLimit) =>
      createGoogle({ apiKey: 'g-key', baseUrl: 'https://google.invalid/v1beta', onRateLimit }),
    {
      requestId: 'req-g-2',
      model: 'gemini-2.5-pro',
      stream: true,
      messages: [{ role: 'user', content: 'search' }],
      thinking: { budgetTokens: 2048 },
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-g-2', 'content-type': 'text/event-stream' },
        raw: googleStreamSse,
      },
    ],
  )
  cases.retryAnd400 = await runChat(
    (onRateLimit) =>
      createGoogle({ apiKey: 'g-key', baseUrl: 'https://google.invalid/v1beta', onRateLimit }),
    { requestId: 'req-g-3', stream: false, messages: [{ role: 'user', content: 'err' }] },
    [
      {
        status: 429,
        headers: { 'retry-after': '1' },
        json: { error: { status: 'RESOURCE_EXHAUSTED', message: 'quota' } },
      },
      { status: 400, json: { error: { message: 'input token count exceeds the maximum' } } },
    ],
  )
  out.google = cases
}

// 3. ai-deepseek
{
  const cases = {}
  cases.missingKey = catchCtor(() => createDeepSeek({ apiKey: '' }))
  const dsNative = createDeepSeek({ apiKey: 'ds-key', modelMap: { 'alias-v': 'deepseek-flash' } })
  const dsCustom = createDeepSeek({ apiKey: 'ds-key', baseUrl: 'https://ds.invalid' })
  cases.estimateImages = {
    nativeOk: dsNative.estimateImageInputTokens({
      model: 'alias-v',
      mediaType: 'image/png',
      data: 'AQID',
    }),
    nativeBadModel: dsNative.estimateImageInputTokens({
      model: 'other',
      mediaType: 'image/png',
      data: 'AQID',
    }),
    nativeBadMime: dsNative.estimateImageInputTokens({
      model: 'deepseek-flash',
      mediaType: 'image/bmp',
      data: 'AQID',
    }),
    customEndpoint: dsCustom.estimateImageInputTokens({
      model: 'deepseek-flash',
      mediaType: 'image/png',
      data: 'AQID',
    }),
  }
  const dsHttpErrors = []
  cases.nonStreamThinking = await runChat(
    (onRateLimit) =>
      createDeepSeek({
        apiKey: 'ds-key',
        baseUrl: 'https://ds.invalid',
        modelMap: { 'ds-alias': 'deepseek-flash' },
        onRateLimit,
      }),
    {
      requestId: 'req-ds-1',
      model: 'ds-alias',
      stream: false,
      system: 'sys',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      serverTools: [{ type: 'web_search', name: 'ws' }],
      thinking: { budgetTokens: 15000 },
      stop: ['END', ''],
      endUserId: 'u-ds',
    },
    [
      {
        status: 200,
        headers: { 'x-ds-trace-id': 'ds-tr-1' },
        json: chatNonStreamJson({
          usage: {
            prompt_tokens: 100,
            completion_tokens: 30,
            prompt_cache_hit_tokens: 40,
            completion_tokens_details: { reasoning_tokens: 10 },
          },
        }),
      },
    ],
  )
  cases.streamNoThinking = await runChat(
    (onRateLimit) =>
      createDeepSeek({ apiKey: 'ds-key', baseUrl: 'https://ds.invalid', onRateLimit }),
    {
      requestId: 'req-ds-2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      tools: commonTools,
      toolChoice: 'required',
      serverTools: [{ type: 'web_search' }],
      temperature: 0.5,
    },
    [
      {
        status: 200,
        headers: { 'x-ds-trace-id': 'ds-tr-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse({ prompt_cache_hit_tokens: 15 }),
      },
    ],
  )
  cases.err402 = await runChat(
    (onRateLimit) =>
      createDeepSeek({ apiKey: 'ds-key', baseUrl: 'https://ds.invalid', onRateLimit }),
    {
      requestId: 'req-ds-3',
      stream: false,
      messages: [{ role: 'user', content: 'pay' }],
      onProviderHttpError: (st, detail) => dsHttpErrors.push({ st, detail }),
    },
    [{ status: 402, json: { error: { message: 'Insufficient Balance' } } }],
  )
  cases.dsHttpErrors = dsHttpErrors
  out.deepseek = cases
}

// 4. ai-xai
{
  const cases = {}
  cases.missingKey = catchCtor(() => createXAI({ apiKey: '' }))
  cases.chatNonStream = await runChat(
    (onRateLimit) => createXAI({ apiKey: 'x-key', baseUrl: 'https://xai.invalid', onRateLimit }),
    {
      requestId: 'req-x-1',
      stream: false,
      system: 'sys',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      thinking: { budgetTokens: 9000 },
      endUserId: 'u-x',
    },
    [{ status: 200, json: chatNonStreamJson() }],
  )
  cases.chatStream = await runChat(
    (onRateLimit) => createXAI({ apiKey: 'x-key', baseUrl: 'https://xai.invalid', onRateLimit }),
    {
      requestId: 'req-x-2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.6,
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-x-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse(),
      },
    ],
  )
  cases.responsesOfficial = await runChat(
    (onRateLimit) => createXAI({ apiKey: 'x-key', baseUrl: 'https://api.x.ai', onRateLimit }),
    {
      requestId: 'req-x-3',
      stream: false,
      system: 'sys',
      messages: [{ role: 'user', content: 'search web' }],
      serverTools: [{ type: 'web_search' }],
      endUserId: 'u-x3',
    },
    [{ status: 200, json: responsesNonStreamJson() }],
  )
  cases.responsesStreamOfficial = await runChat(
    (onRateLimit) => createXAI({ apiKey: 'x-key', baseUrl: 'https://api.x.ai', onRateLimit }),
    {
      requestId: 'req-x-3s',
      stream: true,
      system: 'sys',
      messages: [{ role: 'user', content: 'stream search' }],
      serverTools: [{ type: 'web_search' }],
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-x-3s', 'content-type': 'text/event-stream' },
        raw: responsesStreamSse(),
      },
    ],
  )
  cases.errStringImage = await runChat(
    (onRateLimit) => createXAI({ apiKey: 'x-key', baseUrl: 'https://xai.invalid', onRateLimit }),
    { requestId: 'req-x-4', stream: false, messages: [{ role: 'user', content: 'img' }] },
    [{ status: 400, json: { code: 'invalid_image', error: 'image dimensions too small' } }],
  )
  out.xai = cases
}

// 5. ai-alibaba
{
  const cases = {}
  cases.missingKey = catchCtor(() => createAlibaba({ apiKey: '' }))
  cases.chatNonStream = await runChat(
    (onRateLimit) =>
      createAlibaba({
        apiKey: 'ali-key',
        baseUrl: 'https://ali.invalid',
        modelMap: { 'q-alias': 'qwen4-max' },
        onRateLimit,
      }),
    {
      requestId: 'req-ali-1',
      model: 'q-alias',
      stream: false,
      system: 'sys',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      cacheControl: { type: 'ephemeral' },
      temperature: 0.2,
      endUserId: 'u-ali',
    },
    [{ status: 200, json: chatNonStreamJson() }],
  )
  cases.chatStreamThinking = await runChat(
    (onRateLimit) =>
      createAlibaba({ apiKey: 'ali-key', baseUrl: 'https://ali.invalid', onRateLimit }),
    {
      requestId: 'req-ali-2',
      stream: true,
      messages: [{ role: 'user', content: 'think' }],
      thinking: { budgetTokens: 4096 },
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-ali-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse(),
      },
    ],
  )
  cases.responsesOfficial = await runChat(
    (onRateLimit) =>
      createAlibaba({
        apiKey: 'ali-key',
        baseUrl: 'https://dashscope-us.aliyuncs.com/compatible-mode',
        onRateLimit,
      }),
    {
      requestId: 'req-ali-3',
      stream: true,
      system: 'sys',
      messages: [{ role: 'user', content: 'search' }],
      serverTools: [{ type: 'web_search' }],
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-ali-3', 'content-type': 'text/event-stream' },
        raw: responsesStreamSse(),
      },
    ],
  )
  cases.responsesNonStreamOfficial = await runChat(
    (onRateLimit) =>
      createAlibaba({
        apiKey: 'ali-key',
        baseUrl: 'https://dashscope-us.aliyuncs.com/compatible-mode',
        onRateLimit,
      }),
    {
      requestId: 'req-ali-3n',
      stream: false,
      system: 'sys',
      messages: [{ role: 'user', content: 'search nonstream' }],
      serverTools: [{ type: 'web_search' }],
    },
    [{ status: 200, json: responsesNonStreamJson() }],
  )
  cases.quota429 = await runChat(
    (onRateLimit) =>
      createAlibaba({ apiKey: 'ali-key', baseUrl: 'https://ali.invalid', onRateLimit }),
    { requestId: 'req-ali-4', stream: false, messages: [{ role: 'user', content: 'q' }] },
    [{ status: 429, json: { error: { code: 'BudgetLimitExceeded', message: 'budget exceeded' } } }],
  )
  out.alibaba = cases
}

// 6. ai-minimax
{
  const cases = {}
  cases.missingKey = catchCtor(() => createMiniMax({ apiKey: '' }))
  cases.m4EffortNonStream = await runChat(
    (onRateLimit) =>
      createMiniMax({ apiKey: 'mm-key', baseUrl: 'https://mm.invalid', onRateLimit }),
    {
      requestId: 'req-mm-1',
      model: 'minimax-m4',
      stream: false,
      system: 'sys',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      thinking: { effort: 'high' },
      endUserId: 'u-mm',
    },
    [{ status: 200, json: chatNonStreamJson() }],
  )
  cases.m3NoThinkingStream = await runChat(
    (onRateLimit) =>
      createMiniMax({ apiKey: 'mm-key', baseUrl: 'https://mm.invalid', onRateLimit }),
    {
      requestId: 'req-mm-2',
      model: 'minimax-m3',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.5,
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-mm-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse(),
      },
    ],
  )
  cases.m2ImageStrip = await runChat(
    (onRateLimit) =>
      createMiniMax({ apiKey: 'mm-key', baseUrl: 'https://mm.invalid', onRateLimit }),
    {
      requestId: 'req-mm-3',
      model: 'minimax-m2.5',
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'pic' },
            { type: 'image', mediaType: 'image/png', data: 'AQID' },
          ],
        },
      ],
    },
    [{ status: 200, json: chatNonStreamJson() }],
  )
  cases.unmappedModel = await runChat(
    (onRateLimit) =>
      createMiniMax({ apiKey: 'mm-key', baseUrl: 'https://mm.invalid', onRateLimit }),
    {
      requestId: 'req-mm-4',
      model: 'minimax-m9',
      stream: false,
      messages: [{ role: 'user', content: 'x' }],
    },
    [],
  )
  cases.responsesOfficial = await runChat(
    (onRateLimit) =>
      createMiniMax({ apiKey: 'mm-key', baseUrl: 'https://api.minimax.io', onRateLimit }),
    {
      requestId: 'req-mm-5',
      model: 'minimax-m4',
      stream: false,
      system: 'sys',
      messages: [{ role: 'user', content: 'search' }],
      serverTools: [{ type: 'web_search' }],
    },
    [{ status: 200, json: responsesNonStreamJson() }],
  )
  out.minimax = cases
}

// 7. ai-moonshot
{
  const cases = {}
  cases.missingKey = catchCtor(() => createMoonshot({ apiKey: '' }))
  cases.badRetries = catchCtor(() => createMoonshot({ apiKey: 'ms-key', rateLimitRetries: -1 }))
  cases.k3NonStream = await runChat(
    (onRateLimit) =>
      createMoonshot({ apiKey: 'ms-key', baseUrl: 'https://ms.invalid', onRateLimit }),
    {
      requestId: 'req-ms-1',
      model: 'kimi-k3.1-pro-highspeed',
      stream: false,
      system: 'sys',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      thinking: { effort: 'max' },
      temperature: 0.7,
      endUserId: 'u-ms',
    },
    [{ status: 200, json: chatNonStreamJson() }],
  )
  cases.k2DisabledStream = await runChat(
    (onRateLimit) =>
      createMoonshot({ apiKey: 'ms-key', baseUrl: 'https://ms.invalid', onRateLimit }),
    {
      requestId: 'req-ms-2',
      model: 'kimi-k2.5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-ms-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse(),
      },
    ],
  )
  cases.responsesOfficial = await runChat(
    (onRateLimit) =>
      createMoonshot({ apiKey: 'ms-key', baseUrl: 'https://api.moonshot.ai', onRateLimit }),
    {
      requestId: 'req-ms-3',
      stream: false,
      system: 'sys',
      messages: [{ role: 'user', content: 'search' }],
      serverTools: [{ type: 'web_search' }],
    },
    [{ status: 200, json: responsesNonStreamJson() }],
  )
  cases.responsesStreamOfficial = await runChat(
    (onRateLimit) =>
      createMoonshot({ apiKey: 'ms-key', baseUrl: 'https://api.moonshot.ai', onRateLimit }),
    {
      requestId: 'req-ms-3s',
      stream: true,
      system: 'sys',
      messages: [{ role: 'user', content: 'search stream' }],
      serverTools: [{ type: 'web_search' }],
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-ms-3s', 'content-type': 'text/event-stream' },
        raw: responsesStreamSse(),
      },
    ],
  )
  cases.quota429 = await runChat(
    (onRateLimit) =>
      createMoonshot({ apiKey: 'ms-key', baseUrl: 'https://ms.invalid', onRateLimit }),
    { requestId: 'req-ms-4', stream: false, messages: [{ role: 'user', content: 'q' }] },
    [
      {
        status: 429,
        json: { error: { type: 'exceeded_current_quota_error', message: 'quota reached' } },
      },
    ],
  )
  out.moonshot = cases
}

// 8. ai-zhipu
{
  const cases = {}
  cases.missingKey = catchCtor(() => createZhipu({ apiKey: '' }))
  cases.nonStream = await runChat(
    (onRateLimit) =>
      createZhipu({
        apiKey: 'zp-key',
        baseUrl: 'https://zp.invalid/api/paas',
        modelMap: { 'z-alias': 'glm-5.4' },
        onRateLimit,
      }),
    {
      requestId: 'req-zp-1',
      model: 'z-alias',
      stream: false,
      system: 'sys',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      serverTools: [{ type: 'web_search', name: 'ws', search_engine: 'search_pro' }],
      thinking: { budgetTokens: 10000 },
      endUserId: 'u-zp',
    },
    [{ status: 200, json: chatNonStreamJson({ web_search: [{ title: 'r1' }, { title: 'r2' }] }) }],
  )
  cases.stream = await runChat(
    (onRateLimit) =>
      createZhipu({ apiKey: 'zp-key', baseUrl: 'https://zp.invalid/api/paas', onRateLimit }),
    {
      requestId: 'req-zp-2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.3,
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-zp-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse(),
      },
    ],
  )
  cases.quota1113 = await runChat(
    (onRateLimit) =>
      createZhipu({ apiKey: 'zp-key', baseUrl: 'https://zp.invalid/api/paas', onRateLimit }),
    { requestId: 'req-zp-3', stream: false, messages: [{ role: 'user', content: 'q' }] },
    [{ status: 429, json: { error: { code: '1113', message: 'insufficient balance' } } }],
  )
  out.zhipu = cases
}

// 9. ai-local
{
  const cases = {}
  cases.nonStreamKeyless = await runChat(
    (onRateLimit) =>
      createLocal({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', onRateLimit }),
    {
      requestId: 'req-loc-1',
      stream: false,
      system: 'sys',
      messages: commonMessages,
      tools: commonTools,
      toolChoice: 'required',
      temperature: 0.2,
      stop: ['a', 'b', 'c', 'd', 'e'],
      thinking: { effort: 'low' },
      endUserId: 'u-loc',
      extraBody: { seed: 42, tools: ['ignored'], max_completion_tokens: 999 },
    },
    [{ status: 200, headers: { 'x-request-id': 'tr-loc-1' }, json: chatNonStreamJson() }],
  )
  cases.streamWithKey = await runChat(
    (onRateLimit) =>
      createLocal({ apiKey: 'loc-key', baseUrl: 'http://127.0.0.1:11434/v1', onRateLimit }),
    {
      requestId: 'req-loc-2',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    },
    [
      {
        status: 200,
        headers: { 'x-request-id': 'tr-loc-2', 'content-type': 'text/event-stream' },
        raw: chatStreamSse(),
      },
    ],
  )
  cases.err404 = await runChat(
    (onRateLimit) => createLocal({ baseUrl: 'http://127.0.0.1:11434/v1', onRateLimit }),
    { requestId: 'req-loc-3', stream: false, messages: [{ role: 'user', content: 'missing' }] },
    [{ status: 404, json: { error: { message: 'model not found' } } }],
  )
  out.local = cases
}

process.stdout.write(JSON.stringify(out))
