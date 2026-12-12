import { createProvider as createOpenAI } from '@molecule/api-ai-openai'
import { createProvider as createAnthropic } from '@molecule/api-ai-anthropic'
import { createProvider as createGoogle } from '@molecule/api-ai-google'
import { createProvider as createLocal } from '@molecule/api-ai-local'
import { createProvider as createMiniMax } from '@molecule/api-ai-minimax'
import { createProvider as createAlibaba } from '@molecule/api-ai-alibaba'
import { createProvider as createDeepSeek } from '@molecule/api-ai-deepseek'
import { createProvider as createMoonshot } from '@molecule/api-ai-moonshot'
import { createProvider as createXAI } from '@molecule/api-ai-xai'
import { createProvider as createZhipu } from '@molecule/api-ai-zhipu'

function sseResponse(lines, headers = {}) {
  const text = lines.join('\n') + '\n'
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-request-id': 'trace-1', ...headers },
  })
}

async function collect(iter) {
  const out = []
  for await (const ev of iter) {
    if (ev.type === 'done' && ev.provider) {
      const { requestId, ...rest } = ev.provider
      out.push({
        ...ev,
        provider: { ...rest, hasRequestId: typeof requestId === 'string' && requestId.length > 0 },
      })
    } else {
      out.push(ev)
    }
  }
  return out
}

const results = {}

// 1. Anthropic tool ID sanitization + SSE streaming with thinking, tool_use, usage
{
  let captured
  globalThis.fetch = async (url, init) => {
    captured = {
      url: String(url),
      body: JSON.parse(init.body),
      beta: init.headers['anthropic-beta'],
    }
    return sseResponse([
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-opus-5-5","usage":{"input_tokens":10,"cache_creation_input_tokens":4,"cache_read_input_tokens":6}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hello"}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"t1","name":"lookup","input":{}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"x\\"}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":2}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
      '',
    ])
  }
  const p = createAnthropic({ apiKey: 'k', baseUrl: 'http://local.test' })
  const events = await collect(
    p.chat({
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call.with:bad/chars', name: 'lookup', input: {} }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call.with:bad/chars', content: 'ok' }],
        },
      ],
      system: 'sys',
      thinking: { type: 'enabled', budgetTokens: 2048 },
      tools: [
        { name: 'lookup', description: 'desc', parameters: { type: 'object', properties: {} } },
      ],
      requestId: 'req-anth-1',
    }),
  )
  results.anthropic = {
    captured,
    sanitizedId: captured.body.messages[1].content[0].id,
    events,
  }
}

// 2. OpenAI Responses API SSE (developer input, function call + reasoning replay signature, search, usage)
{
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), body: JSON.parse(init.body) }
    return sseResponse([
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-6-luna"}}',
      '',
      'event: response.output_item.added',
      'data: {"type":"response.output_item.added","item":{"type":"web_search_call","id":"ws_1"}}',
      '',
      'event: response.output_item.done',
      'data: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc"}}',
      '',
      'event: response.output_item.added',
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"calc"}}',
      '',
      'event: response.function_call_arguments.delta',
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"n\\":2}"}',
      '',
      'event: response.output_item.done',
      'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"calc","arguments":"{\\"n\\":2}"}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"done"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-6-luna","usage":{"input_tokens":20,"input_tokens_details":{"cached_tokens":5},"output_tokens":12,"output_tokens_details":{"reasoning_tokens":4}}}}',
      '',
    ])
  }
  const p = createOpenAI({ apiKey: 'k', baseUrl: 'http://local.test', api: 'responses' })
  const events = await collect(
    p.chat({
      system: 'dev-prompt',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 'calc', description: 'math', parameters: { type: 'object', properties: {} } },
      ],
      requestId: 'req-oai-1',
    }),
  )
  results.openaiResponses = { captured, events }
}

// 3. Google Gemini SSE (thinking, functionCall + thoughtSignature, grounding search, meteredOutputTokens)
{
  let captured
  globalThis.fetch = async (url, init) => {
    captured = {
      url: String(url),
      body: JSON.parse(init.body),
      keyHeader: init.headers['X-Goog-Api-Key'],
    }
    return sseResponse([
      'data:{"responseId":"g_1","modelVersion":"gemini-4-hydrogen","candidates":[{"content":{"parts":[{"text":"hmm","thought":true},{"text":"ans"},{"functionCall":{"name":"fn","args":{"a":1}},"thoughtSignature":"AbCd1234=="}]},"groundingMetadata":{"webSearchQueries":["q1","q2"]}}],"usageMetadata":{"promptTokenCount":30,"cachedContentTokenCount":10,"candidatesTokenCount":8,"thoughtsTokenCount":5}}',
      '',
    ])
  }
  const p = createGoogle({ apiKey: 'gk', baseUrl: 'http://local.test/v1beta' })
  const events = await collect(
    p.chat({
      system: 'gsys',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'go' },
            { type: 'image', mediaType: 'image/png', data: 'AA==' },
          ],
        },
      ],
      thinking: { type: 'enabled', budgetTokens: 1024 },
      tools: [{ name: 'fn', description: 'd', parameters: { type: 'object', properties: {} } }],
      serverTools: [{ type: 'google_search' }],
      requestId: 'req-g-1',
    }),
  )
  results.google = { captured, events }
}

// 4. Local AI (no apiKey required, max_tokens, reasoning, 404 error)
{
  let captured
  globalThis.fetch = async (url, init) => {
    captured = {
      url: String(url),
      body: JSON.parse(init.body),
      auth: init.headers['Authorization'] ?? null,
    }
    return Response.json({
      id: 'loc_1',
      model: 'llama3.1',
      choices: [{ message: { content: 'local-ok', reasoning: 'step' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    })
  }
  const p = createLocal({ baseUrl: 'http://local.test/v1' })
  const events = await collect(
    p.chat({
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
      stop: ['a', 'b', 'c', 'd', 'e'],
      requestId: 'req-loc-1',
    }),
  )
  globalThis.fetch = async () => new Response('not found', { status: 404 })
  const err404 = await collect(
    p.chat({ stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  )
  results.local = { captured, events, err404 }
}

// 5. MiniMax (m4 effort thinking, reasoning_split, unknown model line error)
{
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), body: JSON.parse(init.body) }
    return sseResponse([
      'data: {"id":"mm_1","model":"minimax-m4","choices":[{"delta":{"reasoning_content":"r","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":4}}',
      '',
      'data: [DONE]',
      '',
    ])
  }
  const p = createMiniMax({ apiKey: 'mk', baseUrl: 'http://local.test' })
  const events = await collect(
    p.chat({
      model: 'minimax-m4',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budgetTokens: 1024, effort: 'high' },
      requestId: 'req-mm-1',
    }),
  )
  let unknownErr = null
  try {
    await collect(p.chat({ model: 'minimax-m9', messages: [{ role: 'user', content: 'hi' }] }))
  } catch (e) {
    unknownErr = e.message
  }
  results.minimax = { captured, events, unknownErr }
}

// 6. DeepSeek (image token estimate, max_tokens, cache miss usage, finish_reason length error)
{
  const pDefault = createDeepSeek({ apiKey: 'dk' })
  const estimates = [
    pDefault.estimateImageInputTokens({ model: 'deepseek-flash', mediaType: 'image/png' }),
    pDefault.estimateImageInputTokens({ model: 'other', mediaType: 'image/png' }),
    pDefault.estimateImageInputTokens({ model: 'deepseek-flash', mediaType: 'image/tiff' }),
  ]
  globalThis.fetch = async () =>
    sseResponse([
      'data: {"id":"ds_1","model":"deepseek-flash","choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"prompt_cache_hit_tokens":12,"prompt_cache_miss_tokens":8,"completion_tokens":5}}',
      '',
      'data: [DONE]',
      '',
    ])
  const p = createDeepSeek({ apiKey: 'dk', baseUrl: 'http://local.test' })
  const events = await collect(
    p.chat({ messages: [{ role: 'user', content: 'hi' }], requestId: 'req-ds-1' }),
  )
  results.deepseek = { estimates, events }
}

// 7. Alibaba, Moonshot, xAI, Zhipu (SSE usage & provider quirks)
{
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body)
    return sseResponse([
      `data: {"id":"id_1","model":"${b.model}","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":25,"prompt_tokens_details":{"cached_tokens":5,"cache_creation_input_tokens":3},"completion_tokens":6,"completion_tokens_details":{"reasoning_tokens":2}}}`,
      '',
      'data: [DONE]',
      '',
    ])
  }
  results.alibaba = await collect(
    createAlibaba({ apiKey: 'k', baseUrl: 'http://local.test' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      requestId: 'req-ali',
    }),
  )
  results.moonshot = await collect(
    createMoonshot({ apiKey: 'k', baseUrl: 'http://local.test' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      requestId: 'req-moon',
    }),
  )
  results.xai = await collect(
    createXAI({ apiKey: 'k', baseUrl: 'http://local.test' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      requestId: 'req-xai',
    }),
  )
  results.zhipu = await collect(
    createZhipu({ apiKey: 'k', baseUrl: 'http://local.test' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      requestId: 'req-zp',
    }),
  )
}

console.log(JSON.stringify(results))
