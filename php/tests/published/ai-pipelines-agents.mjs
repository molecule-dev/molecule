import { bond as bondGlobal } from '@molecule/api-bond'
import { setProvider as setEmbeddings } from '@molecule/api-ai-embeddings'
import { setProvider as setVectorStore } from '@molecule/api-ai-vector-store'
import { setClient as setHttpClient } from '@molecule/api-http'
import {
  chunkText,
  indexDocument,
  deleteDocument,
  retrieve,
  answerQuestion,
} from '@molecule/api-ai-rag-qa'
import { createWorkflowEngine, safeEvaluateCondition } from '@molecule/api-ai-workflow-engine'
import { provider as llmAgents, AgentRunError } from '@molecule/api-ai-agents-llm'

const out = {}

// 1. ai-rag-qa
{
  const ragCalls = {
    embedDocuments: [],
    embedQuery: [],
    upsert: [],
    delete: [],
    query: [],
    chat: [],
  }
  let nextHits = []
  let nextChatEvents = []

  setEmbeddings({
    name: 'stub-embed',
    async embed(p) {
      return { embeddings: [], model: 'stub', usage: { promptTokens: 0, totalTokens: 0 } }
    },
    async embedQuery(q) {
      ragCalls.embedQuery.push(q)
      return [q.length, 0.5]
    },
    async embedDocuments(texts) {
      ragCalls.embedDocuments.push(texts)
      return texts.map((t, i) => [i + 1, t.length])
    },
  })

  setVectorStore({
    name: 'stub-vec',
    async createCollection() {},
    async deleteCollection() {},
    async upsert(p) {
      ragCalls.upsert.push(p)
    },
    async query(p) {
      ragCalls.query.push(p)
      return nextHits
    },
    async delete(p) {
      ragCalls.delete.push(p)
    },
  })

  bondGlobal('ai', {
    name: 'stub-ai',
    async *chat(params) {
      ragCalls.chat.push(params)
      for (const ev of nextChatEvents) yield ev
    },
  })

  const chunks = {
    short: chunkText('short text', { maxChars: 50 }),
    para: chunkText(
      'First paragraph here.\n\nSecond paragraph has more words to split nicely.\n\nThird paragraph ends.',
      { maxChars: 55, overlap: 10 },
    ),
    sentence: chunkText('Alpha one. Beta two! Gamma three? Delta four and five and six.', {
      maxChars: 35,
      overlap: 5,
      preferParagraphs: false,
    }),
    hardCut: chunkText('abcdefghijklmnopqrstuvwxyz0123456789', { maxChars: 12, overlap: 4 }),
    boundaryPara: chunkText('1234567890\n\nabcdefghij', { maxChars: 11, overlap: 2 }),
  }

  const indexedIds = await indexDocument({
    collection: 'kb',
    documentId: 'doc-1',
    text: 'Alpha paragraph.\n\nBeta paragraph with extra words for chunking.',
    metadata: { source: 'guide.md' },
    chunking: { maxChars: 35, overlap: 5 },
  })

  nextHits = [
    {
      record: {
        id: 'doc-1::0',
        content: 'Alpha paragraph.',
        metadata: { source: 'guide.md', chunk_index: 0 },
      },
      score: 0.92,
    },
    { record: { id: 'doc-1::1' }, score: 0.71 },
  ]
  const retrieved = await retrieve({
    collection: 'kb',
    query: 'what is alpha?',
    topK: 3,
    filter: { source: 'guide.md' },
  })

  nextHits = []
  const emptyAnswer = await answerQuestion({
    collection: 'kb',
    question: 'missing topic?',
  })

  nextHits = [
    {
      record: { id: 'doc-1::0', content: 'Alpha is 42.', metadata: { source: 'guide.md' } },
      score: 0.95,
    },
    {
      record: { id: 'doc-1::1', content: 'Beta is 99.', metadata: { source: 'guide.md' } },
      score: 0.8,
    },
  ]
  nextChatEvents = [
    { type: 'thinking', content: 'hmm' },
    { type: 'text', content: 'Alpha is ' },
    { type: 'text', content: '42 [1].' },
    { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
  ]
  const groundedDefault = await answerQuestion({
    collection: 'kb',
    question: 'What is Alpha?',
  })

  nextChatEvents = [{ type: 'text', content: 'Custom: 42' }]
  const groundedCustom = await answerQuestion({
    collection: 'kb',
    question: 'Value?',
    topK: 2,
    filter: { source: 'guide.md' },
    model: 'test-model',
    temperature: 0.7,
    promptTemplate: 'CTX={{CONTEXT}} Q={{QUESTION}}',
  })

  await deleteDocument({ collection: 'kb', documentId: 'doc-1', maxChunks: 4 })

  out.ragQa = {
    chunks,
    indexedIds,
    retrieved,
    emptyAnswer,
    groundedDefault,
    groundedCustom,
    calls: ragCalls,
  }
}

// 2. ai-workflow-engine
{
  const condCtx = {
    event: 'purchase',
    amount: 150,
    discount: -10,
    active: true,
    empty: '',
    zero: 0,
    nil: null,
    items: ['a', 'b', 'c'],
    nested: { label: "it's\nok" },
  }
  const condExpressions = [
    '$.event === "purchase"',
    "$.event !== 'refund'",
    '$.amount >= 150 && $.amount < 200',
    '$.amount <= 100 || $.active',
    '!$.empty && !$.zero',
    '$.discount === -10',
    '$.items[1] === "b"',
    '$.items.length === 3',
    '$.event.length === 8',
    '$.nested.label === "it\'s\\nok"',
    '$.missing === undefined',
    '$.nil === null',
    '$.nil == undefined',
    '$.nil == false',
    '$.nil == 0',
    '$.__proto__',
    '$.constructor',
    '$.prototype',
    '($.amount > 100 && $.active) || false',
    'process.exit(1)',
    '$.event === "unterminated',
    '$.amount === 150 extra',
  ]
  const conditionResults = {}
  for (const expr of condExpressions) {
    conditionResults[expr] = safeEvaluateCondition(expr, condCtx)
  }

  const httpCalls = []
  let httpShouldFail = false
  setHttpClient({
    async request(url, options) {
      httpCalls.push({ url, options })
      if (httpShouldFail) throw new Error('HTTP 502 Bad Gateway')
      return {
        status: 201,
        statusText: 'Created',
        headers: { 'x-id': '7' },
        data: { ok: true, id: 7 },
      }
    },
    async get() {
      throw new Error('unused')
    },
    async post() {
      throw new Error('unused')
    },
    async put() {
      throw new Error('unused')
    },
    async patch() {
      throw new Error('unused')
    },
    async delete() {
      throw new Error('unused')
    },
  })

  const wfAiCalls = []
  bondGlobal('ai', {
    name: 'wf-ai',
    async *chat(params) {
      wfAiCalls.push(params)
      yield { type: 'text', content: 'Summary: ' }
      yield { type: 'text', content: 'great' }
    },
  })

  const actionCalls = []
  const engine = createWorkflowEngine({
    triggers: {
      'order.created': async (ctx) => ({ total: ctx.amount * 2, flag: true }),
      'boom.trigger': async () => {
        throw new Error('trigger exploded')
      },
    },
    actions: {
      notify: async (params) => {
        actionCalls.push(params)
        return { sent: true, to: params.channel }
      },
      fail: async () => {
        throw new Error('action boom')
      },
    },
  })

  const runs = {}
  runs.unknownTrigger = await engine.execute({ trigger: 'nope', steps: [] })
  runs.throwingTrigger = await engine.execute({
    trigger: 'boom.trigger',
    triggerInput: { id: 1 },
    steps: [],
  })
  runs.conditionSkipped = await engine.execute({
    trigger: 'order.created',
    triggerInput: { amount: 10 },
    steps: [
      { type: 'condition', expression: '$.total > 100' },
      { type: 'action', action: 'notify', params: { channel: '#never' } },
    ],
  })
  runs.fullPipeline = await engine.execute({
    trigger: 'order.created',
    triggerInput: { amount: 60, user: { name: 'Ada' } },
    steps: [
      { type: 'condition', expression: '$.total === 120 && $.flag' },
      { type: 'delay', ms: 0 },
      {
        type: 'http',
        method: 'POST',
        url: 'https://hooks.invalid/orders/${$.user.name}',
        headers: { 'x-total': '${$.total}' },
        params: { missing: '${$.missing.deep}' },
        body: { flag: '${$.flag}', list: ['${$.amount}', 5] },
        output: 'hook.res',
      },
      {
        type: 'action',
        action: 'notify',
        params: { channel: '#sales', text: 'Order ${$.hook.res.data.id} for ${$.user.name}' },
        output: 'alert',
      },
      {
        type: 'ai_prompt',
        prompt: 'Summarize ${$.user.name} total=${$.total}',
        output: 'ai.summary',
      },
    ],
  })
  runs.unknownAction = await engine.execute({
    trigger: 'order.created',
    triggerInput: { amount: 5 },
    steps: [{ type: 'action', action: 'missing.act' }],
  })
  runs.throwingAction = await engine.execute({
    trigger: 'order.created',
    triggerInput: { amount: 5 },
    steps: [{ type: 'action', action: 'fail' }],
  })
  httpShouldFail = true
  runs.httpError = await engine.execute({
    trigger: 'order.created',
    triggerInput: { amount: 5 },
    steps: [{ type: 'http', url: 'https://hooks.invalid/fail' }],
  })
  httpShouldFail = false
  runs.unsupportedStep = await engine.execute({
    trigger: 'order.created',
    triggerInput: { amount: 5 },
    steps: [{ type: 'bogus_step' }],
  })

  const customEngine = createWorkflowEngine({
    triggers: { go: async () => ({}) },
    actions: {},
    conditionEvaluator: (expr, ctx) => expr === 'ALLOW' && ctx.ok === true,
  })
  runs.customEvaluator = await customEngine.execute({
    trigger: 'go',
    triggerInput: { ok: true },
    steps: [{ type: 'condition', expression: 'ALLOW' }],
  })

  out.workflowEngine = {
    conditionResults,
    runs,
    httpCalls,
    actionCalls,
    wfAiCalls,
  }
}

// 3. ai-agents-llm
{
  const runCase = async (fn) => {
    try {
      return { ok: true, value: await fn() }
    } catch (e) {
      return {
        ok: false,
        isAgentRunError: e instanceof AgentRunError,
        name: e.name,
        message: e.message,
        usage: e instanceof AgentRunError ? e.usage : null,
        steps: e instanceof AgentRunError ? e.steps : null,
      }
    }
  }

  let scriptedTurns = []
  let recordedRequests = []
  const bindScripted = (turns, name = null) => {
    scriptedTurns = [...turns]
    recordedRequests = []
    const prov = {
      name: name ?? 'scripted',
      async *chat(params) {
        recordedRequests.push({
          ...params,
          messages: structuredClone(params.messages),
          tools: params.tools?.map((t) => t.name),
          signal: params.signal ? { aborted: !!params.signal.aborted } : undefined,
        })
        const next = scriptedTurns.shift()
        if (!next) throw new Error('No scripted turn left')
        if (next.throwBefore) throw new Error(next.throwBefore)
        for (const ev of next.events) yield ev
        if (next.throwAfter) throw new Error(next.throwAfter)
      },
    }
    if (name) bondGlobal('ai', name, prov)
    else bondGlobal('ai', prov)
  }

  const cases = {}
  bindScripted([])
  cases.name = llmAgents.name
  cases.noTaskOrMessages = await runCase(() => llmAgents.run({}))
  cases.bothTaskAndMessages = await runCase(() =>
    llmAgents.run({ task: 'hi', messages: [{ role: 'user', content: 'hi' }] }),
  )
  cases.badToolLimitZero = await runCase(() => llmAgents.run({ task: 'hi', maxToolResultChars: 0 }))
  cases.badToolLimitFrac = await runCase(() =>
    llmAgents.run({ task: 'hi', maxToolResultChars: 0.9 }),
  )
  cases.badMaxSteps = await runCase(() => llmAgents.run({ task: 'hi', maxSteps: Infinity }))
  cases.missingNamedProvider = await runCase(() =>
    llmAgents.run({ task: 'hi', provider: 'no-such-ai' }),
  )

  // Multi-turn with tools (ok, unknown, throwing), thinking, cacheControl, onEvent, truncation with surrogate pair
  bindScripted([
    {
      events: [
        { type: 'thinking', content: 'Plan step 1.' },
        { type: 'text', content: 'Calling tools.' },
        { type: 'tool_use', id: 'c1', name: 'echo', input: { text: '1234😀567890' } },
        { type: 'tool_use', id: 'c2', name: 'missing_tool', input: {} },
        { type: 'tool_use', id: 'c3', name: 'boom', input: { x: 1 } },
        {
          type: 'done',
          usage: {
            inputTokens: 10,
            outputTokens: 20,
            cacheCreationInputTokens: 3,
            cacheReadInputTokens: 4,
          },
        },
      ],
    },
    {
      events: [
        { type: 'text', content: 'Final answer.' },
        { type: 'done', usage: { inputTokens: 15, outputTokens: 8, cacheReadInputTokens: 6 } },
      ],
    },
  ])
  const seenEvents = []
  const multiTurnRes = await runCase(() =>
    llmAgents.run({
      task: 'Run tools',
      system: 'Be crisp.',
      model: 'm-1',
      maxTokens: 512,
      temperature: 0.1,
      thinking: { budgetTokens: 1024 },
      cacheControl: { type: 'ephemeral' },
      maxToolResultChars: 5.9, // floors to 5, splits surrogate pair '😀' at index 4-5 -> cuts to 4!
      tools: [
        {
          name: 'echo',
          description: 'Echo',
          parameters: { type: 'object' },
          execute: async (inp) => inp.text,
        },
        {
          name: 'boom',
          description: 'Boom',
          parameters: { type: 'object' },
          execute: async () => {
            throw new Error('tool exploded')
          },
        },
      ],
      onEvent: (ev) => seenEvents.push(ev),
    }),
  )
  cases.multiTurn = { result: multiTurnRes, requests: recordedRequests, seenEvents }

  // Named provider + messages mode + stream: false + object tool result
  bindScripted(
    [
      {
        events: [
          { type: 'tool_use', id: 'o1', name: 'obj', input: {} },
          { type: 'done', usage: { inputTokens: 3, outputTokens: 4 } },
        ],
      },
      {
        events: [
          { type: 'text', content: 'Done via named.' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 6 } },
        ],
      },
    ],
    'named-ai',
  )
  const namedRes = await runCase(() =>
    llmAgents.run({
      provider: 'named-ai',
      messages: [{ role: 'user', content: 'from history' }],
      stream: false,
      tools: [
        {
          name: 'obj',
          description: 'Obj',
          parameters: { type: 'object' },
          execute: async () => ({ a: 1, b: 'ok' }),
        },
      ],
    }),
  )
  cases.namedMessages = { result: namedRes, requests: recordedRequests }

  // Mid-run provider error with usage snapshot (no done event)
  bindScripted([
    {
      events: [
        { type: 'tool_use', id: 't1', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 7, outputTokens: 3 } },
      ],
    },
    {
      events: [
        { type: 'usage', usage: { inputTokens: 11, outputTokens: 2 } },
        { type: 'error', message: 'rate limited' },
        { type: 'error', message: 'second ignored' },
      ],
    },
  ])
  cases.providerErrorMidRun = await runCase(() =>
    llmAgents.run({
      task: 'fail mid run',
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'ok',
        },
      ],
    }),
  )

  // Abort signal before tool execution
  const ac = new AbortController()
  bindScripted([
    {
      events: [
        { type: 'tool_use', id: 'a1', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 4, outputTokens: 2 } },
      ],
    },
  ])
  ac.abort()
  cases.abortedBeforeTool = await runCase(() =>
    llmAgents.run({
      task: 'abort me',
      signal: ac.signal,
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'never',
        },
      ],
    }),
  )

  // Step budget exhausted: default with lastText vs without lastText
  bindScripted([
    {
      events: [
        { type: 'text', content: 'Partial progress.' },
        { type: 'tool_use', id: 'b1', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } },
      ],
    },
  ])
  cases.budgetWithLastText = await runCase(() =>
    llmAgents.run({
      task: 'loop',
      maxSteps: 1,
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'ok',
        },
      ],
    }),
  )

  bindScripted([
    {
      events: [
        { type: 'tool_use', id: 'b2', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } },
      ],
    },
  ])
  cases.budgetNoText = await runCase(() =>
    llmAgents.run({
      task: 'loop',
      maxSteps: 1,
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'ok',
        },
      ],
    }),
  )

  // finalSynthesisOnBudgetExhaustion: ok, tool request, reasoning-only, empty
  bindScripted([
    {
      events: [
        { type: 'tool_use', id: 's1', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 3 } },
      ],
    },
    {
      events: [
        { type: 'text', content: 'Synthesized final answer.' },
        { type: 'done', usage: { inputTokens: 9, outputTokens: 4 } },
      ],
    },
  ])
  const synthOk = await runCase(() =>
    llmAgents.run({
      task: 'synth ok',
      maxSteps: 1,
      finalSynthesisOnBudgetExhaustion: true,
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'evidence',
        },
      ],
    }),
  )
  cases.synthOk = { result: synthOk, requests: recordedRequests }

  bindScripted([
    {
      events: [
        { type: 'tool_use', id: 's2', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
      ],
    },
    {
      events: [
        { type: 'text', content: 'want tool' },
        { type: 'tool_use', id: 's3', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } },
      ],
    },
  ])
  cases.synthToolReq = await runCase(() =>
    llmAgents.run({
      task: 'synth tool',
      maxSteps: 1,
      finalSynthesisOnBudgetExhaustion: true,
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'ok',
        },
      ],
    }),
  )

  bindScripted([
    {
      events: [
        { type: 'tool_use', id: 's4', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
      ],
    },
    {
      events: [
        { type: 'thinking', content: 'still thinking' },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 2 } },
      ],
    },
  ])
  cases.synthReasoningOnly = await runCase(() =>
    llmAgents.run({
      task: 'synth reasoning',
      maxSteps: 1,
      finalSynthesisOnBudgetExhaustion: true,
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'ok',
        },
      ],
    }),
  )

  bindScripted([
    {
      events: [
        { type: 'tool_use', id: 's5', name: 'noop', input: {} },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
      ],
    },
    { events: [{ type: 'done', usage: { inputTokens: 2, outputTokens: 2 } }] },
  ])
  cases.synthEmpty = await runCase(() =>
    llmAgents.run({
      task: 'synth empty',
      maxSteps: 1,
      finalSynthesisOnBudgetExhaustion: true,
      tools: [
        {
          name: 'noop',
          description: 'Noop',
          parameters: { type: 'object' },
          execute: async () => 'ok',
        },
      ],
    }),
  )

  out.agentsLlm = cases
}

process.stdout.write(JSON.stringify(out))
