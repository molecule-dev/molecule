import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bond, unbond } from '@molecule/api-bond'

for (const key of [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]) {
  delete process.env[key]
}

bond('logger', {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
})

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks).toString('utf8')
      const result = await handler(req, body, res)
      if (result === null) return // handler wrote streaming response directly
      const status = result.status ?? 200
      const headers = { 'Content-Type': 'application/json', ...(result.headers ?? {}) }
      res.writeHead(status, headers)
      if (result.body === undefined) {
        res.end('')
      } else if (Buffer.isBuffer(result.body) || typeof result.body === 'string') {
        res.end(result.body)
      } else {
        res.end(JSON.stringify(result.body))
      }
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

async function collect(iterable) {
  const events = []
  for await (const evt of iterable) events.push(evt)
  return events
}

async function captureError(fn) {
  try {
    await fn()
    return { threw: false }
  } catch (err) {
    return {
      threw: true,
      name: err?.name ?? 'Error',
      message: err?.message ?? String(err),
      code: err?.code ?? null,
      status: err?.status ?? null,
      errorKey: err?.errorKey ?? null,
      sourceLang: err?.sourceLang ?? null,
      targetLang: err?.targetLang ?? null,
      partialText: err?.partialText ?? null,
      maxOutputTokens: err?.maxOutputTokens ?? null,
      usage: err?.usage ?? null,
      stepsCount: Array.isArray(err?.steps) ? err.steps.length : null,
    }
  }
}

if (input.mode === 'google') {
  delete process.env.GOOGLE_AI_API_KEY
  delete process.env.GOOGLE_AI_BASE_URL
  delete process.env.GOOGLE_AI_MODEL

  const googleAi = await import('@molecule/api-ai-google')
  const missingKeyErr = await captureError(() => googleAi.createProvider())

  const recorded = []
  let rateLimitCalls = 0
  let overloadedCalls = 0

  const srv = await startServer((req, body, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const parsed = body ? JSON.parse(body) : null
    recorded.push({
      path: u.pathname + u.search,
      apiKey: req.headers['x-goog-api-key'] ?? null,
      hasRequestId: Boolean(req.headers['x-mol-request-id']),
      body: parsed,
    })

    if (u.pathname.includes('gemini-3-pro:generateContent')) {
      return {
        body: {
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Thinking step', thought: true },
                  { toolCall: { toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['q1', 'q2'] } } },
                  { text: 'Final answer' },
                  {
                    functionCall: { name: 'lookup', args: { q: 'abc' } },
                    thoughtSignature: 'sigOK==',
                  },
                ],
              },
              groundingMetadata: { webSearchQueries: ['q1', 'q2', 'q3'] },
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            cachedContentTokenCount: 25,
            candidatesTokenCount: 40,
            thoughtsTokenCount: 10,
          },
        },
      }
    }

    if (u.pathname.includes('gemini-2.0-flash:generateContent')) {
      return {
        body: {
          candidates: [{ content: { parts: [{ text: 'Old model ok' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        },
      }
    }

    if (u.pathname.includes('gemini-3-pro:streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': 'trace-g-1' })
      res.write(
        'data: {"modelVersion":"gemini-3-pro-001","responseId":"resp-g-1","candidates":[{"content":{"parts":[{"text":"Plan","thought":true}]}}]}\n\n' +
          'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}],"usageMetadata":{"promptTokenCount":50,"cachedContentTokenCount":10,"candidatesTokenCount":5,"thoughtsTokenCount":3}}\n\n' +
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"lookup","args":{"q":"abc"}},"thoughtSignature":"sigABC=="}]}}],"usageMetadata":{"promptTokenCount":50,"cachedContentTokenCount":10,"candidatesTokenCount":12,"thoughtsTokenCount":3}}\n\n',
      )
      res.end()
      return null
    }

    if (u.pathname.includes('rate-limit-model:generateContent')) {
      rateLimitCalls++
      if (rateLimitCalls === 1) {
        return {
          status: 429,
          headers: { 'Retry-After': '0' },
          body: { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } },
        }
      }
      return {
        body: {
          candidates: [{ content: { parts: [{ text: 'Recovered' }] } }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
        },
      }
    }

    if (u.pathname.includes('err-400-ctx:generateContent')) {
      return {
        status: 400,
        body: { error: { message: 'The input token count exceeds the maximum allowed.' } },
      }
    }
    if (u.pathname.includes('err-400-bad:generateContent')) {
      return { status: 400, body: { error: { message: 'Invalid tool declaration schema.' } } }
    }
    if (u.pathname.includes('err-401:generateContent')) {
      return { status: 401, body: { error: { message: 'API key not valid.' } } }
    }
    if (u.pathname.includes('err-503:generateContent')) {
      overloadedCalls++
      return {
        status: 503,
        headers: { 'Retry-After': '0' },
        body: { error: { status: 'UNAVAILABLE', message: 'Backend overloaded' } },
      }
    }
    if (u.pathname.includes('err-stream:streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"Part"}]}}]}\n\n')
      res.write(
        'data: {"error":{"status":"UNAVAILABLE","code":503,"message":"overloaded mid-stream"}}\n\n',
      )
      res.end()
      return null
    }

    return { status: 404, body: { error: { message: 'not found' } } }
  })

  try {
    const rateLimits = []
    const ai = googleAi.createProvider({
      apiKey: 'g-test-key',
      baseUrl: srv.url,
      onRateLimit: (ev) =>
        rateLimits.push({
          provider: ev.provider,
          model: ev.model,
          status: ev.status,
          attempt: ev.attempt,
          willRetry: ev.willRetry,
          retryAfterSeconds: ev.retryAfterSeconds ?? null,
          upstreamError: ev.upstreamError ?? null,
        }),
    })

    const nonStreamEvents = await collect(
      ai.chat({
        model: 'gemini-3-pro',
        system: 'Sys top',
        messages: [
          { role: 'system', content: 'Sys inline' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Hi' },
              { type: 'image', mediaType: 'image/png', data: 'AQID' },
            ],
          },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'tu_1',
                name: 'lookup',
                input: { q: 'x' },
                signature: 'validSig==',
              },
              {
                type: 'tool_use',
                id: 'tu_2',
                name: 'foreign',
                input: { a: 1 },
                signature: 'invalid sig!',
              },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'tu_2', content: { ok: true } },
            ],
          },
        ],
        tools: [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object' } }],
        serverTools: [{ type: 'google_search' }],
        toolChoice: { type: 'tool', name: 'lookup' },
        thinking: { effort: 'high' },
        temperature: 0.2,
        maxTokens: 1024,
        extraBody: { safetySettings: [{ category: 'HARM' }], generationConfig: { topP: 0.9 } },
        stream: false,
      }),
    )
    const reqNonStream = recorded[recorded.length - 1]

    await collect(
      ai.chat({
        model: 'gemini-2.0-flash',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { budgetTokens: 2048 },
        stream: false,
      }),
    )
    const reqOldModel = recorded[recorded.length - 1]

    const streamEvents = (
      await collect(
        ai.chat({
          model: 'gemini-3-pro',
          messages: [{ role: 'user', content: 'stream' }],
          requestId: 'req-goog-1',
          stream: true,
        }),
      )
    ).filter((e) => e.type !== 'keep_alive')

    const retryEvents = await collect(
      ai.chat({
        model: 'rate-limit-model',
        messages: [{ role: 'user', content: 'retry' }],
        stream: false,
      }),
    )

    const err400Ctx = await collect(
      ai.chat({ model: 'err-400-ctx', messages: [{ role: 'user', content: 'x' }], stream: false }),
    )
    const err400Bad = await collect(
      ai.chat({ model: 'err-400-bad', messages: [{ role: 'user', content: 'x' }], stream: false }),
    )
    const err401 = await collect(
      ai.chat({ model: 'err-401', messages: [{ role: 'user', content: 'x' }], stream: false }),
    )
    const err503 = await collect(
      ai.chat({ model: 'err-503', messages: [{ role: 'user', content: 'x' }], stream: false }),
    )
    const errMidStream = (
      await collect(
        ai.chat({ model: 'err-stream', messages: [{ role: 'user', content: 'x' }], stream: true }),
      )
    ).filter((e) => e.type !== 'keep_alive')

    // Normalize endpoint in streaming done event so C# compares against its own server URL
    for (const ev of streamEvents) {
      if (ev.provider?.endpoint) ev.provider.endpoint = '<BASE_URL>'
    }

    console.log(
      JSON.stringify({
        name: ai.name,
        missingKeyErr,
        reqNonStream,
        reqOldModelHasThinking: Boolean(reqOldModel.body?.generationConfig?.thinkingConfig),
        nonStreamEvents,
        streamEvents,
        retryEvents,
        rateLimitCount: rateLimitCalls,
        overloadedCalls,
        rateLimitsFirst: rateLimits[0] ?? null,
        err400Ctx,
        err400Bad,
        err401,
        err503,
        errMidStream,
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'local') {
  delete process.env.LOCAL_AI_API_KEY
  delete process.env.LOCAL_AI_BASE_URL
  delete process.env.LOCAL_AI_MODEL
  delete process.env.OLLAMA_BASE_URL

  const localAi = await import('@molecule/api-ai-local')
  const recorded = []
  let retryHits = 0

  const srv = await startServer((req, body, res) => {
    const parsed = body ? JSON.parse(body) : null
    recorded.push({
      path: req.url,
      authorization: req.headers.authorization ?? null,
      hasRequestId: Boolean(req.headers['x-mol-request-id']),
      body: parsed,
    })

    const m = parsed?.model
    if (m === 'non-stream-model') {
      return {
        headers: { 'x-request-id': 'loc-trace-1' },
        body: {
          id: 'cmpl-1',
          model: 'non-stream-model',
          choices: [
            {
              message: {
                role: 'assistant',
                reasoning_content: 'deliberating',
                content: 'Answer text',
                tool_calls: [
                  {
                    id: 'tc_1',
                    type: 'function',
                    function: { name: 'calc', arguments: '{"x":7}' },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 80,
            prompt_tokens_details: { cached_tokens: 20 },
            completion_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 8 },
          },
        },
      }
    }
    if (m === 'stream-model') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': 'loc-trace-2' })
      res.write(
        'data: {"id":"cmpl-s1","model":"stream-model","choices":[{"delta":{"reasoning_content":"step1"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"Hi!"}}]}\n\n' +
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"calc","arguments":"{\\"x\\":"}}]}}]}\n\n' +
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"9}"}}]}}]}\n\n' +
          'data: {"usage":{"prompt_tokens":40,"prompt_tokens_details":{"cached_tokens":10},"completion_tokens":15,"completion_tokens_details":{"reasoning_tokens":4}}}\n\n' +
          'data: [DONE]\n\n',
      )
      res.end()
      return null
    }
    if (m === 'retry-model') {
      retryHits++
      if (retryHits === 1) {
        return {
          status: 429,
          headers: { 'Retry-After': '0' },
          body: { error: { message: 'busy' } },
        }
      }
      return {
        body: {
          id: 'cmpl-r',
          model: 'retry-model',
          choices: [{ message: { content: 'Back online' } }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        },
      }
    }
    if (m === 'err-404') return { status: 404, body: { error: { message: 'model not found' } } }
    if (m === 'err-400-ctx')
      return { status: 400, body: { error: { message: 'maximum context length exceeded' } } }
    if (m === 'err-400-bad') return { status: 400, body: { error: { message: 'bad parameter' } } }
    if (m === 'err-401') return { status: 401, body: { error: { message: 'unauthorized' } } }
    if (m === 'err-502') return { status: 502, body: { error: { message: 'bad gateway' } } }
    if (m === 'err-stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"error":{"code":"rate_limit","message":"429 busy"}}\n\n')
      res.end()
      return null
    }
    if (m === 'err-mismatch') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        'data: {"request_id":"someone-elses-req","choices":[{"delta":{"content":"leak"}}]}\n\n',
      )
      res.end()
      return null
    }
    return { status: 404, body: {} }
  })

  try {
    const rateLimits = []
    const keyless = localAi.createProvider({
      baseUrl: srv.url,
      onRateLimit: (ev) =>
        rateLimits.push({
          provider: ev.provider,
          model: ev.model,
          status: ev.status,
          attempt: ev.attempt,
          willRetry: ev.willRetry,
          retryAfterSeconds: ev.retryAfterSeconds ?? null,
        }),
    })
    const authed = localAi.createProvider({ baseUrl: srv.url, apiKey: 'loc-secret' })

    const nonStreamEvents = await collect(
      keyless.chat({
        model: 'non-stream-model',
        system: 'Be concise',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look' },
              { type: 'image', mediaType: 'image/png', data: 'AQID' },
              { type: 'document', mediaType: 'application/pdf', data: 'AA==' },
            ],
          },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tc_0', name: 'calc', input: { x: 1 } }],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tc_0', content: { sum: 2 } }],
          },
        ],
        stop: ['a', 'b', 'c', 'd', 'e'],
        thinking: { effort: 'medium' },
        tools: [{ name: 'calc', description: 'Calc', parameters: { type: 'object' } }],
        toolChoice: 'required',
        endUserId: 'eu-1',
        requestId: 'req-loc-ns',
        extraBody: {
          seed: 7,
          tools: 'poison',
          tool_choice: 'poison',
          stream_options: 'poison',
          max_completion_tokens: 99,
        },
        stream: false,
      }),
    )
    const reqKeyless = recorded[recorded.length - 1]

    await collect(
      authed.chat({
        model: 'non-stream-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    )
    const reqAuthedAuthHeader = recorded[recorded.length - 1].authorization

    const streamEvents = (
      await collect(
        keyless.chat({
          model: 'stream-model',
          messages: [{ role: 'user', content: 'stream' }],
          requestId: 'req-loc-1',
          stream: true,
        }),
      )
    ).filter((e) => e.type !== 'keep_alive')

    const retryEvents = await collect(
      keyless.chat({
        model: 'retry-model',
        messages: [{ role: 'user', content: 'retry' }],
        requestId: 'req-loc-retry',
        stream: false,
      }),
    )

    const err404 = await collect(
      keyless.chat({ model: 'err-404', messages: [{ role: 'user', content: 'x' }], stream: false }),
    )
    const err400Ctx = await collect(
      keyless.chat({
        model: 'err-400-ctx',
        messages: [{ role: 'user', content: 'x' }],
        stream: false,
      }),
    )
    const err400Bad = await collect(
      keyless.chat({
        model: 'err-400-bad',
        messages: [{ role: 'user', content: 'x' }],
        stream: false,
      }),
    )
    const err401 = await collect(
      keyless.chat({ model: 'err-401', messages: [{ role: 'user', content: 'x' }], stream: false }),
    )
    const err502 = await collect(
      keyless.chat({ model: 'err-502', messages: [{ role: 'user', content: 'x' }], stream: false }),
    )
    const errStream = (
      await collect(
        keyless.chat({
          model: 'err-stream',
          messages: [{ role: 'user', content: 'x' }],
          stream: true,
        }),
      )
    ).filter((e) => e.type !== 'keep_alive')
    const errMismatch = (
      await collect(
        keyless.chat({
          model: 'err-mismatch',
          messages: [{ role: 'user', content: 'x' }],
          requestId: 'req-ours',
          stream: true,
        }),
      )
    ).filter((e) => e.type !== 'keep_alive')

    for (const list of [nonStreamEvents, streamEvents, retryEvents]) {
      for (const ev of list) {
        if (ev.provider?.endpoint) ev.provider.endpoint = '<BASE_URL>'
      }
    }

    console.log(
      JSON.stringify({
        name: keyless.name,
        reqKeyless,
        reqAuthedAuthHeader,
        nonStreamEvents,
        streamEvents,
        retryEvents,
        retryHits,
        rateLimits,
        err404,
        err400Ctx,
        err400Bad,
        err401,
        err502,
        errStream,
        errMismatch,
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'agents') {
  const { setProvider } = await import('@molecule/api-ai')
  const { provider: agents, AgentRunError } = await import('@molecule/api-ai-agents-llm')

  const valNeither = await captureError(() => agents.run({}))
  const valBoth = await captureError(() =>
    agents.run({ task: 'a', messages: [{ role: 'user', content: 'b' }] }),
  )
  const valBadMaxChars = await captureError(() => agents.run({ task: 'a', maxToolResultChars: 0 }))
  const valBadMaxSteps = await captureError(() => agents.run({ task: 'a', maxSteps: Infinity }))
  const valMissingNamed = await captureError(() =>
    agents.run({ task: 'a', provider: 'no-such-ai' }),
  )

  // Multi-step tool loop with truncation (surrogate pair boundary), unknown tool, throwing tool, thinking retention
  let turnNum = 0
  let turn2Messages = null
  setProvider({
    name: 'mock-agent-ai',
    async *chat(opts) {
      turnNum++
      if (turnNum === 1) {
        yield { type: 'thinking', content: 'plan first' }
        yield { type: 'text', content: 'Calling tools' }
        yield { type: 'tool_use', id: 'c1', name: 'add', input: { a: 2, b: 3 } }
        yield { type: 'tool_use', id: 'c2', name: 'boom', input: {} }
        yield { type: 'tool_use', id: 'c3', name: 'ghost', input: {} }
        yield { type: 'tool_use', id: 'c4', name: 'big', input: {} }
        yield {
          type: 'done',
          usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 4 },
        }
      } else {
        turn2Messages = structuredClone(opts.messages)
        yield { type: 'text', content: 'Done: 5' }
        yield { type: 'done', usage: { inputTokens: 20, outputTokens: 7, cacheReadInputTokens: 4 } }
      }
    },
  })

  const tools = [
    {
      name: 'add',
      description: 'Add',
      parameters: { type: 'object' },
      execute: async ({ a, b }) => a + b,
    },
    {
      name: 'boom',
      description: 'Fail',
      parameters: { type: 'object' },
      execute: async () => {
        throw new Error('kaboom')
      },
    },
    {
      name: 'big',
      description: 'Big',
      parameters: { type: 'object' },
      execute: async () => 'abcd\ud83d\ude00efgh',
    },
  ]
  const loopResult = await agents.run({
    task: 'compute',
    tools,
    maxToolResultChars: 5,
    thinking: { effort: 'low' },
  })

  // Mid-run provider error preserves partial usage (including lastSnapshot) & completed steps
  let errTurn = 0
  setProvider({
    name: 'mock-err-ai',
    async *chat() {
      errTurn++
      if (errTurn === 1) {
        yield { type: 'tool_use', id: 'e1', name: 'add', input: { a: 1, b: 1 } }
        yield { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } }
      } else {
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 4 } }
        yield { type: 'error', message: 'upstream boom' }
      }
    },
  })
  let midRunErr = null
  try {
    await agents.run({ task: 'fail mid', tools })
  } catch (err) {
    midRunErr = {
      isAgentRunError: err instanceof AgentRunError,
      message: err.message,
      usage: err.usage,
      stepsCount: err.steps?.length ?? null,
    }
  }

  // Budget exhaustion: default (no text -> budget note)
  setProvider({
    name: 'mock-budget',
    async *chat() {
      yield { type: 'tool_use', id: 'b1', name: 'add', input: { a: 1, b: 2 } }
      yield { type: 'done', usage: { inputTokens: 5, outputTokens: 3 } }
    },
  })
  const budgetNote = await agents.run({ task: 'loop', tools, maxSteps: 1 })

  // Final synthesis on budget exhaustion: success
  let synTurn = 0
  let synTurnTools = 'unset'
  setProvider({
    name: 'mock-syn-ok',
    async *chat(opts) {
      synTurn++
      if (synTurn === 1) {
        yield { type: 'tool_use', id: 's1', name: 'add', input: { a: 4, b: 6 } }
        yield { type: 'done', usage: { inputTokens: 6, outputTokens: 2 } }
      } else {
        synTurnTools = opts.tools ?? null
        yield { type: 'text', content: 'Synthesized: 10' }
        yield { type: 'done', usage: { inputTokens: 12, outputTokens: 4 } }
      }
    },
  })
  const synOk = await agents.run({
    task: 'sum',
    tools,
    maxSteps: 1,
    finalSynthesisOnBudgetExhaustion: true,
  })

  // Final synthesis failure modes: renewed tool request, reasoning-only, empty
  const runSynFailure = async (turn2Events) => {
    let t = 0
    setProvider({
      name: 'mock-syn-fail',
      async *chat() {
        t++
        if (t === 1) {
          yield { type: 'tool_use', id: 'f1', name: 'add', input: { a: 1, b: 1 } }
          yield { type: 'done', usage: { inputTokens: 3, outputTokens: 2 } }
        } else {
          for (const e of turn2Events) yield e
        }
      },
    })
    return captureError(() =>
      agents.run({ task: 'sum', tools, maxSteps: 1, finalSynthesisOnBudgetExhaustion: true }),
    )
  }

  const synToolErr = await runSynFailure([
    { type: 'tool_use', id: 'f2', name: 'add', input: { a: 2, b: 2 } },
    { type: 'done', usage: { inputTokens: 5, outputTokens: 1 } },
  ])
  const synReasoningOnlyErr = await runSynFailure([
    { type: 'thinking', content: 'still thinking' },
    { type: 'done', usage: { inputTokens: 5, outputTokens: 1 } },
  ])
  const synEmptyErr = await runSynFailure([
    { type: 'done', usage: { inputTokens: 5, outputTokens: 1 } },
  ])

  unbond('ai')

  console.log(
    JSON.stringify({
      name: agents.name,
      validation: { valNeither, valBoth, valBadMaxChars, valBadMaxSteps, valMissingNamed },
      loop: { loopResult, turn2Messages },
      midRunErr,
      budgetNote,
      synthesis: { synOk, synTurnTools, synToolErr, synReasoningOnlyErr, synEmptyErr },
    }),
  )
} else if (input.mode === 'teleocr') {
  const teleocr = await import('@molecule/api-ocr-teleocr')

  let capturedReq = null
  const mockAi = {
    name: 'mock-teleocr-ai',
    async *chat(opts) {
      capturedReq = opts
      yield { type: 'text', content: '  Hello ' }
      yield { type: 'text', content: 'OCR World  ' }
      yield { type: 'done', usage: { inputTokens: 100, outputTokens: 12 } }
    },
  }
  const p = teleocr.createProvider({ ai: mockAi })
  const ocrResult = await p.recognize(
    { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'image/png' },
    { language: 'fr' },
  )

  const truncProvider = teleocr.createProvider({
    ai: {
      name: 'mock-trunc',
      async *chat() {
        yield { type: 'text', content: 'cut off text ' }
        yield { type: 'done', usage: { inputTokens: 50, outputTokens: 10 } }
      },
    },
    maxOutputTokens: 10,
  })
  const truncErr = await captureError(() =>
    truncProvider.recognize({ data: new Uint8Array([9]), mimeType: 'image/jpeg' }),
  )

  const errProvider = teleocr.createProvider({
    ai: {
      name: 'mock-err',
      async *chat() {
        yield { type: 'error', message: 'vllm down', errorKey: 'ai.error.apiError' }
      },
    },
  })
  const modelErr = await captureError(() =>
    errProvider.recognize({ data: new Uint8Array([9]), mimeType: 'image/png' }),
  )

  console.log(
    JSON.stringify({
      constants: {
        name: p.name,
        defaultModel: teleocr.DEFAULT_TELEOCR_MODEL,
        defaultMaxTokens: teleocr.DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
        systemPrompt: teleocr.TELEOCR_SYSTEM_PROMPT,
        prompts: teleocr.TELEOCR_PROMPTS,
        layoutImageSize: teleocr.TELEOCR_LAYOUT_IMAGE_SIZE,
        otslTokens: [...teleocr.OTSL_TOKENS],
      },
      otsl: {
        simple: teleocr.convertOtslToHtml('<fcel>A<fcel>B<nl><fcel>1<fcel>2<nl>'),
        spans: teleocr.convertOtslToHtml(
          '<fcel>Header<lcel><nl><fcel>Left<fcel>R1<nl><ucel><fcel>R2<nl>',
        ),
        xcel: teleocr.convertOtslToHtml('<fcel>Big<lcel><fcel>C<nl><ucel><xcel><fcel>D<nl>'),
        escaped: teleocr.convertOtslToHtml('<fcel>a < b & "c" \'d\'<nl>'),
        passthrough: teleocr.convertOtslToHtml('<table><tr><td>ok</td></tr></table>'),
        empty: teleocr.convertOtslToHtml(''),
      },
      formulas: {
        brackets: teleocr.formatFormula('\\[E = mc^2\\]'),
        bare: teleocr.formatFormula('x^2 + y^2'),
        alreadyDouble: teleocr.formatFormula('$$already$$'),
        alreadySingle: teleocr.formatFormula('$inline$'),
      },
      recognize: { capturedReq, ocrResult, truncErr, modelErr },
    }),
  )
} else if (input.mode === 'madlad') {
  const madlad = await import('@molecule/api-ai-translation-madlad')

  const knownSet = new Set([
    'ms_Arab',
    'de',
    'zh',
    'zh_Hant',
    'no',
    'pt',
    'es',
    'he',
    'id',
    'fil',
    'kk',
  ])
  const codes = [
    'de',
    'DE',
    'zh',
    'zh-CN',
    'zh-TW',
    'zh_Hant',
    'zh-hk-foo',
    'nb',
    'pt-BR',
    'es-MX',
    'iw',
    'in',
    'tl',
    'ms_Arab',
  ]
  const mappedCodes = Object.fromEntries(
    codes.map((c) => [c, madlad.toMadladLanguage(c, knownSet)]),
  )

  const nameCodes = ['en', 'de', 'zh', 'zh_Hant', 'no', 'fil', 'kk', 'ms_Arab', 'bad!tag']
  const mappedNames = Object.fromEntries(nameCodes.map((c) => [c, madlad.languageName(c)]))

  const splitSample = madlad.splitProtected('Hi {{name}}, {{count}} items!', [
    '{{name}}',
    '{{count}}',
  ])
  const maskedForms = madlad.MARKER_FORMS.map((f) => ({
    name: f.name,
    masked: madlad.maskWith(splitSample.pieces, f),
    intactOk: madlad.markersIntact(
      madlad.maskWith(splitSample.pieces, f),
      splitSample.originals.length,
      f,
    ),
    intactMissing: madlad.markersIntact('Hi [0]', splitSample.originals.length, f),
    unmasked: madlad.unmaskWith(madlad.maskWith(splitSample.pieces, f), splitSample.originals, f),
  }))

  let translateCalls = 0
  let authHeader = null
  const srv = await startServer((req, body) => {
    if (req.url === '/languages') {
      authHeader = req.headers.authorization ?? null
      return { body: { languages: ['de', 'kk', 'zh_Hant'] } }
    }
    if (req.url === '/translate') {
      translateCalls++
      const { texts, target } = JSON.parse(body)
      const translations = texts.map((t) => {
        // Item 0: keeps [0]
        if (t.includes('PASS1')) return `${target}:${t}`
        // Item 1: drops [0], keeps <x0/>
        if (t.includes('PASS2')) return t.includes('<x0/>') ? `${target}:${t}` : `${target}:dropped`
        // Item 2: drops [0] & <x0/>, keeps ⟦0⟧
        if (t.includes('PASS3')) return t.includes('⟦0⟧') ? `${target}:${t}` : `${target}:dropped`
        // Item 3: drops ALL markers -> piece fallback translates pieces individually
        if (t.includes('PIECE')) {
          if (t.includes('[0]') || t.includes('<x0/>') || t.includes('⟦0⟧'))
            return `${target}:dropped`
          return `${target}:${t}`
        }
        return `${target}:${t}`
      })
      return { body: { translations } }
    }
    return { status: 404, body: { error: 'not found' } }
  })

  try {
    const provider = madlad.createProvider({ baseUrl: srv.url, apiKey: 'madlad-key', batchSize: 2 })
    const res = await provider.translate({
      text: ['PASS1 {{x}} ok', 'PASS2 {{x}} ok', 'PASS3 {{x}} ok', 'PIECE {{x}} tail'],
      sourceLang: 'en',
      targetLang: 'zh-TW',
      protect: ['{{x}}'],
    })
    const unsupportedErr = await captureError(() =>
      provider.translate({ text: 'Hello', targetLang: 'zz-unknown' }),
    )
    const languages = await provider.getSupportedLanguages()
    const usage = await provider.getUsage()

    console.log(
      JSON.stringify({
        name: provider.name,
        mappedCodes,
        mappedNames,
        splitSample,
        maskedForms,
        isTranslatableAlpha: madlad.isTranslatable(' hello '),
        isTranslatablePunct: madlad.isTranslatable(' — ! '),
        assembled: madlad.assemblePieces(['Hello ', ' !'], ['Hallo', ' !'], ['{{name}}']),
        authHeader,
        translateCalls,
        translateResult: res,
        unsupportedErr,
        languages,
        usage: {
          characterCount: usage.characterCount,
          isInfinity: usage.characterLimit === Infinity,
        },
      }),
    )
  } finally {
    await srv.close()
  }
} else if (input.mode === 'bergamot') {
  const bergamot = await import('@molecule/api-ai-translation-bergamot')

  const codes = ['en', 'DE', 'pt-BR', 'zh', 'zh-CN', 'zh-TW', 'zh-hant-tw', 'no', 'iw', 'in', 'tl']
  const mappedCodes = Object.fromEntries(codes.map((c) => [c, bergamot.toBergamotLanguage(c)]))

  const nameCodes = ['en', 'de', 'ja', 'zh-Hans', 'zh-Hant', 'nb', 'fil', 'bad!tag']
  const mappedNames = Object.fromEntries(nameCodes.map((c) => [c, bergamot.languageName(c)]))

  const filterExprs = [
    undefined,
    "env.appinfo.OS == 'Linux'",
    "env.appinfo.OS == 'Darwin'",
    "env.appinfo.OS == 'Darwin' || env.channel == 'release'",
    "env.channel != 'nightly' && env.appinfo.OS == 'Linux'",
    "env.unknown == 'x'",
  ]
  const filterResults = filterExprs.map((e) => bergamot.matchesServer(e))

  const protectText = 'Hello {{name}}, count {{n}}!'
  const spans = bergamot.findProtected(protectText, ['{{name}}', '{{n}}'])
  const maskedTok = bergamot.maskTokens(protectText, ['{{name}}', '{{n}}'])
  const maskedHtmlPlain = bergamot.maskHtml('a < b & {{name}}', ['{{name}}'], false)
  const maskedHtmlMarkup = bergamot.maskHtml('<b>{{name}}</b>', ['{{name}}'], true)
  const unmaskedEn = bergamot.unmaskHtml(
    'Hallo<x id="0"></x>Welt',
    [{ text: '{{name}}', spaceBefore: true, spaceAfter: true }],
    'Hello {{name}} World',
    false,
  )
  const unmaskedJa = bergamot.unmaskHtml(
    'こんにちは<x id="0"></x>世界',
    [{ text: '{{name}}', spaceBefore: true, spaceAfter: true }],
    'Hello {{name}} World',
    false,
  )
  const unmaskedMarkup = bergamot.unmaskHtml(
    '<b><x id="0"></x></b>',
    [{ text: '{{name}}', spaceBefore: false, spaceAfter: false }],
    '<b>{{name}}</b>',
    true,
  )

  const files = new Map()
  const addFile = (location, content) => {
    const buf = Buffer.from(content)
    const hash = createHash('sha256').update(buf).digest('hex')
    files.set('/attachments/' + location, buf)
    return { hash, size: buf.length, location }
  }
  const mkPair = (fromLang, toLang, version, filter_expression) => [
    {
      name: `model.${fromLang}${toLang}.intgemm.alphas.bin`,
      fromLang,
      toLang,
      version,
      fileType: 'model',
      attachment: addFile(
        `${fromLang}-${toLang}-${version}-model.bin`,
        `M:${fromLang}:${toLang}:${version}`,
      ),
      ...(filter_expression ? { filter_expression } : {}),
    },
    {
      name: `lex.${fromLang}${toLang}.s2t.bin`,
      fromLang,
      toLang,
      version,
      fileType: 'lex',
      attachment: addFile(
        `${fromLang}-${toLang}-${version}-lex.bin`,
        `L:${fromLang}:${toLang}:${version}`,
      ),
      ...(filter_expression ? { filter_expression } : {}),
    },
    {
      name: `vocab.${fromLang}${toLang}.spm`,
      fromLang,
      toLang,
      version,
      fileType: 'vocab',
      attachment: addFile(
        `${fromLang}-${toLang}-${version}-vocab.spm`,
        `V:${fromLang}:${toLang}:${version}`,
      ),
      ...(filter_expression ? { filter_expression } : {}),
    },
  ]

  const records = [
    ...mkPair('en', 'de', '1.0'),
    ...mkPair('en', 'de', '2.0'),
    ...mkPair('en', 'de', '3.0'), // exceeds MAX_MODEL_MAJOR_VERSION=2
    ...mkPair('de', 'en', '1.0'),
    ...mkPair('en', 'ja', '1.0'),
    ...mkPair('en', 'fr', '1.0', "env.appinfo.OS == 'Darwin'"), // filtered out
  ]

  const selectedEnDe = bergamot.selectModelSet(records, 'en', 'de')
  const pairs = bergamot.availablePairs(records)

  const srv = await startServer((req) => {
    if (req.url === '/records') return { body: { data: records } }
    if (files.has(req.url)) {
      return { headers: { 'Content-Type': 'application/octet-stream' }, body: files.get(req.url) }
    }
    return { status: 404, body: { error: 'not found' } }
  })

  const cacheDir = mkdtempSync(join(tmpdir(), 'mol-bergamot-ref-'))
  try {
    const engineCalls = []
    const provider = bergamot.createProvider({
      cacheDir,
      recordsUrl: `${srv.url}/records`,
      attachmentsUrl: `${srv.url}/attachments/`,
      engine: {
        async translate(req) {
          engineCalls.push({
            modelKeys: req.models.map((m) => m.key),
            texts: req.texts,
            html: req.html,
          })
          return req.texts.map((t) => {
            if (!req.html && t.includes('DROP')) return 'DE:dropped_token'
            return `${req.models.map((m) => m.to).join('>')}:${t}`
          })
        },
        async close() {},
      },
    })

    const directRes = await provider.translate({
      text: ['KEEP {{name}}', 'DROP {{name}}'],
      sourceLang: 'en',
      targetLang: 'de',
      protect: ['{{name}}'],
    })
    const sameRes = await provider.translate({
      text: 'Echo me',
      sourceLang: 'en',
      targetLang: 'EN-US',
    })
    const pivotRes = await provider.translate({ text: 'Hallo', sourceLang: 'de', targetLang: 'ja' })
    const htmlRes = await provider.translate({
      text: '<b>Hi {{name}}</b>',
      sourceLang: 'en',
      targetLang: 'de',
      protect: ['{{name}}'],
      tagHandling: 'html',
    })
    const unsupportedErr = await captureError(() =>
      provider.translate({ text: 'Hi', sourceLang: 'en', targetLang: 'kk' }),
    )
    const sourceLangs = await provider.getSupportedLanguages('source')
    const targetLangs = await provider.getSupportedLanguages('target')
    const usage = await provider.getUsage()

    console.log(
      JSON.stringify({
        constants: {
          name: provider.name,
          defaultRecordsUrl: bergamot.DEFAULT_RECORDS_URL,
          defaultAttachmentsUrl: bergamot.DEFAULT_ATTACHMENTS_URL,
          maxModelMajorVersion: bergamot.MAX_MODEL_MAJOR_VERSION,
          runtimeWasmSha256: bergamot.BERGAMOT_RUNTIME.wasm.sha256,
          runtimeGlueSha256: bergamot.BERGAMOT_RUNTIME.glue.sha256,
        },
        mappedCodes,
        mappedNames,
        filterResults,
        protect: {
          escaped: bergamot.escapeHtml('a < b > c & d'),
          decoded: bergamot.decodeEntities('&amp;&lt;&gt;&quot;&apos;&nbsp;&#65;&#x42;'),
          spans,
          maskedTok,
          intactOk: bergamot.tokensIntact(maskedTok, spans.length),
          intactBad: bergamot.tokensIntact('Hello ⟦0⟧', spans.length),
          unmaskedTok: bergamot.unmaskTokens(maskedTok, spans),
          maskedHtmlPlain,
          maskedHtmlMarkup,
          unmaskedEn,
          unmaskedJa,
          unmaskedMarkup,
        },
        registry: {
          selectedEnDeVersion: selectedEnDe?.version ?? null,
          pairs,
        },
        translate: {
          engineCalls,
          directRes,
          sameRes,
          pivotRes,
          htmlRes,
          unsupportedErr,
          sourceLangs,
          targetLangs,
          usage: {
            characterCount: usage.characterCount,
            isInfinity: usage.characterLimit === Infinity,
          },
        },
      }),
    )
  } finally {
    await srv.close()
    rmSync(cacheDir, { recursive: true, force: true })
  }
}
