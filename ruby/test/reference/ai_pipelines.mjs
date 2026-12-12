import * as aiCore from '@molecule/api-ai'
import { unbondAll } from '@molecule/api-bond'
import * as docExtract from '@molecule/api-ai-document-extraction'
import * as emailComposer from '@molecule/api-ai-email-composer'
import * as embeddingsCore from '@molecule/api-ai-embeddings'
import * as imageGenCore from '@molecule/api-ai-image-generation'
import * as imagePipeline from '@molecule/api-ai-image-generation-pipeline'
import * as modPipeline from '@molecule/api-ai-moderation-pipeline'
import * as quizGen from '@molecule/api-ai-quiz-generation'
import * as ragQa from '@molecule/api-ai-rag-qa'
import * as vectorCore from '@molecule/api-ai-vector-store'
import * as workflowEngine from '@molecule/api-ai-workflow-engine'
import * as dbCore from '@molecule/api-database'
import * as httpCore from '@molecule/api-http'
import * as loggerCore from '@molecule/api-logger'

function streamEvents(events) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const ev of events) yield ev
    },
  }
}

function throwingStream(msg) {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => Promise.reject(new Error(msg)) }
    },
  }
}

async function captureAsync(fn) {
  try {
    return { ok: await fn() }
  } catch (e) {
    return { error: e.message }
  }
}

function makeChatAdapter(replies) {
  const calls = []
  let idx = 0
  return {
    calls,
    provider: {
      chat(req) {
        calls.push(req)
        const reply = replies[idx++]
        if (reply?.throwSync) throw new Error(reply.throwSync)
        if (reply?.throwStream) return throwingStream(reply.throwStream)
        return streamEvents(reply)
      },
    },
  }
}

async function runDocExtraction() {
  const fields = [
    { name: 'invoice_number', description: 'The invoice number', type: 'string', required: true },
    { name: 'total', description: 'Total amount', type: 'number', required: true },
    { name: 'notes', description: 'Free-form notes', type: 'string' },
  ]
  const replies = [
    [
      {
        type: 'text',
        content:
          '{"data":{"invoice_number":"INV-1","total":100,"notes":"x"},"confidence":{"invoice_number":0.99},"reasoning":"r"}',
      },
    ],
    [
      {
        type: 'text',
        content: '```json\n{"data":{"invoice_number":"INV-2"},"reasoning":"r"}\n```',
      },
    ],
    [
      {
        type: 'text',
        content:
          'Here is data:\n```json\n{"data":{"invoice_number":"INV-9"},"reasoning":"r"}\n```\nThanks!',
      },
    ],
    [{ type: 'text', content: 'totally not json' }],
    [
      { type: 'tool_use', name: 'x' },
      { type: 'text', content: '{"data":{"invoice_number":"INV-5"}}' },
    ],
  ]
  const adapter = makeChatAdapter(replies)
  aiCore.setProvider(adapter.provider)
  const inputs = [
    { text: 'INVOICE BODY', fields },
    { text: 'doc', fields, context: 'a vendor invoice' },
    { text: 'doc', fields, temperature: 0.5, model: 'm-x' },
    { text: 'doc', fields },
    { text: 'doc', fields },
  ]
  const results = []
  for (const inp of inputs) results.push(await docExtract.extractFields(inp))

  const missingCases = [
    [{ data: { invoice_number: 'INV-1', total: null, notes: 'n' } }, fields],
    [{ data: { invoice_number: 'INV-1' } }, fields],
    [{ data: { invoice_number: 'X', total: 10 } }, fields],
    [{ data: { invoice_number: 'X', total: 10, notes: 'n' } }, fields],
    [{ data: {} }, [{ name: 'a', description: 'a', type: 'string' }]],
  ].map(([r, f]) => ({ result: r, fields: f, missing: docExtract.missingRequiredFields(r, f) }))

  return { inputs, calls: adapter.calls, results, missingCases }
}

async function runEmailComposer() {
  const replies = [
    [
      {
        type: 'text',
        content: '{"subject":"Hi","body":"Hello.\\n\\nThanks,\\nA","reasoning":"r"}',
      },
    ],
    [{ type: 'text', content: 'not json at all' }],
    [{ type: 'text', content: '```json\n{"subject":"S","body":"B"}\n```' }],
    [{ type: 'text', content: '{"subject":"R1","body":"B1"}' }],
    [{ type: 'text', content: '{"subject":"R2","body":"B2"}' }],
    [
      { type: 'tool_use', name: 'x' },
      { type: 'text', content: '{"subject":"S3","body":"B3"}' },
    ],
  ]
  const adapter = makeChatAdapter(replies)
  aiCore.setProvider(adapter.provider)
  const inputs = [
    { brief: 'say hi' },
    { brief: 'broken json' },
    {
      brief: 'CONFIRM SHIPMENT',
      audience: 'warehouse team',
      senderName: 'Jane Doe',
      tone: 'apologetic',
      length: 'short',
    },
    {
      brief: 'reply politely',
      tone: 'concise',
      length: 'long',
      inReplyTo: { from: 'alice@x.test', subject: 'Q3', body: 'Send report?' },
    },
    { brief: 'partial reply', inReplyTo: { body: 'just body' }, model: 'test-model' },
    { brief: 'non-text stream', tone: 'enthusiastic' },
  ]
  const results = []
  for (const inp of inputs) results.push(await emailComposer.composeEmail(inp))
  return { inputs, calls: adapter.calls, results }
}

async function runImageGenPipeline() {
  const styleCases = [
    ['a cat', 'photorealistic'],
    ['a cat', '  oil painting  '],
    ['a cat', null],
    ['a cat', ''],
    ['a cat', '   '],
  ].map(([p, m]) => ({ prompt: p, modifier: m, out: imagePipeline.applyStyleToPrompt(p, m) }))

  const modelCases = [
    [undefined, 'openai'],
    ['gpt-image-1', 'openai'],
    ['dall-e-3', 'openai'],
    ['reverie-print', 'openai'],
    ['reverie-xl-v3', 'openai'],
    ['reverie-xl-v3', 'stability'],
  ].map(([m, p]) => ({
    brandModel: m ?? null,
    provider: p,
    out: imagePipeline.defaultResolveModel(m, p) ?? null,
  }))

  // No image provider bonded
  imageGenCore.setProvider(null)
  const noProvider = await imagePipeline.runImageGeneration({ prompt: 'a cat' })

  const genCalls = []
  const genReplies = [
    { images: [{ url: 'https://x/img.png', revisedPrompt: 'fluffy cat' }] },
    { images: [{ base64: 'iVBORw0KG' }] },
    { images: [{ url: 'https://x/u.png', base64: 'zzz' }] },
    { images: [] },
    { throwMsg: 'rate limited' },
    { images: [{ url: 'https://x/custom.png' }] },
  ]
  let gIdx = 0
  imageGenCore.setProvider({
    async generate(params) {
      genCalls.push(params)
      const r = genReplies[gIdx++]
      if (r.throwMsg) throw new Error(r.throwMsg)
      return r
    },
  })
  const genInputs = [
    { prompt: 'a cat', stylePromptModifier: 'photorealistic' },
    { prompt: 'a dog', model: 'reverie-xl-v3', provider: 'openai' },
    { prompt: 'a bird', size: '512x512', style: 'vivid', model: 'reverie-print' },
    { prompt: 'empty' },
    { prompt: 'boom' },
    { prompt: 'custom', model: 'reverie-xl-v3', provider: 'openai', useCustomResolver: true },
  ]
  const genResults = []
  for (const inp of genInputs) {
    const opts = inp.useCustomResolver ? { ...inp, resolveModel: (m, p) => `${p}:${m}` } : inp
    genResults.push(await imagePipeline.runImageGeneration(opts))
  }

  // enhancePrompt
  aiCore.setProvider(null)
  const enhNone = await imagePipeline.enhancePrompt({ prompt: 'a cat' })

  const enhAdapter = makeChatAdapter([
    [
      { type: 'text', content: 'A-' },
      { type: 'text', text: 'B' },
    ],
    [
      { type: 'text', text: 'partial-' },
      { type: 'error', message: 'boom' },
    ],
    [{ type: 'text', content: '   \n  ' }],
    { throwSync: 'boom' },
    [{ type: 'text', content: 'custom sys' }],
    [{ type: 'text', content: 'fallback enhanced' }],
  ])
  const namedAdapter = makeChatAdapter([[{ type: 'text', content: 'named enhanced' }]])
  aiCore.setProvider(enhAdapter.provider)
  aiCore.setProvider('special', namedAdapter.provider)

  const enhResults = [
    await imagePipeline.enhancePrompt({ prompt: 'x' }),
    await imagePipeline.enhancePrompt({ prompt: 'orig' }),
    await imagePipeline.enhancePrompt({ prompt: 'ws' }),
    await imagePipeline.enhancePrompt({ prompt: 'sync' }),
    await imagePipeline.enhancePrompt({
      prompt: 'c',
      maxTokens: 200,
      temperature: 0.2,
      system: 'SYS',
    }),
    await imagePipeline.enhancePrompt({ prompt: 'n', providerName: 'special' }),
    await imagePipeline.enhancePrompt({ prompt: 'fb', providerName: 'missing' }),
  ]
  unbondAll('ai')

  return {
    styleCases,
    modelCases,
    noProvider,
    genCalls,
    genResults,
    enhNone,
    enhCalls: enhAdapter.calls,
    namedCalls: namedAdapter.calls,
    enhResults,
  }
}

async function runModerationPipeline() {
  const logs = { error: [], warn: [] }
  loggerCore.setLogger({
    trace() {},
    debug() {},
    info() {},
    warn(...a) {
      logs.warn.push(a.map((x) => (x instanceof Error ? x.message : x)))
    },
    error(...a) {
      logs.error.push(
        a.map((x) =>
          x && typeof x === 'object' && x.error instanceof Error ? { error: x.error.message } : x,
        ),
      )
    },
  })
  const dbRows = []
  let failDb = false
  dbCore.setStore({
    async create(table, data) {
      if (failDb) throw new Error('db down')
      dbRows.push({ table, data })
      return { data: { id: `audit-${dbRows.length}` } }
    },
  })

  const replies = [
    [
      {
        type: 'text',
        content:
          '{"scores":{"hate":0.1,"harassment":0.2,"sexual":0,"self_harm":0,"violence":0.05,"illegal":0,"spam":0,"misinformation":0,"pii":0},"reasoning":"benign"}',
      },
    ],
    [
      {
        type: 'text',
        content:
          '```json\n{"scores":{"hate":2.5,"harassment":-0.3,"spam":"not-a-number","pii":null,"violence":"0.45"},"reasoning":"clamped"}\n```',
      },
    ],
    [{ type: 'text', content: '{"scores":{"bogus":0.5},"reasoning":"bad"}' }],
    [{ type: 'text', content: 'not json at all' }],
    [{ type: 'error', message: 'rate limited' }],
    { throwStream: 'connection reset' },
    [{ type: 'text', content: '{"scores":{"hate":0.9},"reasoning":"slur"}' }],
    [{ type: 'text', content: '{"scores":{"hate":0.1},"reasoning":"ok"}' }],
    [{ type: 'text', content: '{"scores":{"hate":0.9},"reasoning":"auditfail"}' }],
    [{ type: 'text', content: 'garbage' }],
    [{ type: 'text', content: 'garbage' }],
    [{ type: 'text', content: 'garbage' }],
    [{ type: 'text', content: 'garbage' }],
    [{ type: 'text', content: 'garbage' }],
  ]
  const adapter = makeChatAdapter(replies)
  aiCore.setProvider(adapter.provider)

  const classifyOuts = []
  for (let i = 0; i < 6; i++) {
    const out = await modPipeline.classify(`payload-${i}`)
    classifyOuts.push({
      scores: out.scores,
      reasoning: out.reasoning,
      error: out.error ? out.error.message : null,
    })
  }

  const policyCases = [
    [
      [
        { category: 'hate', score: 0.1 },
        { category: 'spam', score: 0.2 },
      ],
      'r',
      undefined,
    ],
    [[{ category: 'hate', score: 0.9 }], 'r', undefined],
    [
      [
        { category: 'hate', score: 0.75 },
        { category: 'violence', score: 0.99 },
        { category: 'spam', score: 0.95 },
      ],
      'r',
      undefined,
    ],
    [[{ category: 'self_harm', score: 0.6 }], 'r', undefined],
    [
      [
        { category: 'violence', score: 1.0 },
        { category: 'hate', score: 0.6 },
      ],
      'r',
      { thresholds: { hate: 0.5 }, action: 'block' },
    ],
    [[{ category: 'hate', score: 0.1 }], 'r', { thresholds: { hate: 0.9 }, action: 'block' }],
  ].map(([scores, reasoning, policy]) => modPipeline.applyPolicy(scores, reasoning, policy))

  const modOuts = []
  modOuts.push(
    await modPipeline.moderate({
      content: 'evil words',
      ownerId: 'user-1',
      resource: { type: 'comment', id: 'c-9' },
    }),
  )
  // 499 ASCII chars + astral emoji (2 UTF-16 code units) -> split surrogate stripped
  modOuts.push(await modPipeline.moderate({ content: 'a'.repeat(499) + '😀tail' }))
  failDb = true
  modOuts.push(await modPipeline.moderate({ content: 'audit fail test' }))
  failDb = false
  // Error routing: default flag, explicit block, explicit allow, env block, explicit beats env
  modOuts.push(await modPipeline.moderate({ content: 'err-default' }))
  modOuts.push(
    await modPipeline.moderate({
      content: 'err-block',
      policy: { ...modPipeline.DEFAULT_POLICY, onError: 'block' },
      audit: false,
    }),
  )
  modOuts.push(
    await modPipeline.moderate({
      content: 'err-allow',
      policy: { ...modPipeline.DEFAULT_POLICY, onError: 'allow' },
      audit: false,
    }),
  )
  process.env.MODERATION_ON_ERROR = 'block'
  modOuts.push(
    await modPipeline.moderate({
      content: 'err-env',
      policy: { thresholds: { hate: 0.7 }, action: 'flag' },
      audit: false,
    }),
  )
  process.env.MODERATION_ON_ERROR = 'allow'
  modOuts.push(
    await modPipeline.moderate({
      content: 'err-override',
      policy: { thresholds: { hate: 0.7 }, action: 'flag', onError: 'block' },
      audit: false,
    }),
  )
  delete process.env.MODERATION_ON_ERROR

  return {
    defaultPolicy: modPipeline.DEFAULT_POLICY,
    calls: adapter.calls,
    classifyOuts,
    policyCases,
    modOuts,
    dbRows,
    logs,
  }
}

async function runQuizGeneration() {
  const sampleQuiz = {
    questions: [
      {
        id: 'q1',
        type: 'multiple_choice',
        prompt: 'A?',
        options: ['A', 'B'],
        answer: 'A',
        explanation: 'hidden',
      },
      { id: 'q2', type: 'short_answer', prompt: 'Define X', answer: 'a definition' },
    ],
  }
  const replies = [
    [
      {
        type: 'text',
        content:
          '{"source_summary":"about cats","questions":[{"id":"q1","type":"multiple_choice","prompt":"P","options":["A","B"],"answer":"A"}]}',
      },
    ],
    [{ type: 'text', content: 'junk' }],
    [{ type: 'text', content: '```json\n{"questions":[]}\n```' }],
    [
      {
        type: 'text',
        content:
          '[{"question_id":"q1","submitted":"A","correct":true,"score":1.0,"feedback":"yes"},{"question_id":"q2","submitted":"a defn","correct":false,"score":0.5,"feedback":"close"}]',
      },
    ],
    [
      {
        type: 'text',
        content:
          'Grades:\n```json\n[{"question_id":"q1","submitted":"x","correct":false,"score":0.333},{"question_id":"q2","submitted":"y","correct":false,"score":0.334}]\n```',
      },
    ],
    [{ type: 'text', content: '[]' }],
    [{ type: 'text', content: 'nope' }],
    [{ type: 'text', content: '[{"question_id":"q1","submitted":"A","correct":true}]' }],
  ]
  const adapter = makeChatAdapter(replies)
  aiCore.setProvider(adapter.provider)

  const genOuts = [
    await quizGen.generateQuiz({ source: 'cats are felines' }),
    await quizGen.generateQuiz({ source: 'x' }),
    await quizGen.generateQuiz({
      source: 'MITOSIS',
      questionCount: 8,
      types: ['true_false', 'short_answer'],
      difficulty: 'hard',
      model: 'q-model',
    }),
  ]
  const gradeOuts = [
    await quizGen.gradeResponses({
      quiz: sampleQuiz,
      responses: [
        { question_id: 'q1', submitted: 'A' },
        { question_id: 'q2', submitted: 'a defn' },
      ],
    }),
    await quizGen.gradeResponses({
      quiz: sampleQuiz,
      responses: [
        { question_id: 'q1', submitted: 'x' },
        { question_id: 'q2', submitted: 'y' },
      ],
    }),
    await quizGen.gradeResponses({ quiz: { questions: [] }, responses: [] }),
    await quizGen.gradeResponses({
      quiz: sampleQuiz,
      responses: [{ question_id: 'q1', submitted: 'A' }],
    }),
    await quizGen.gradeResponses({
      quiz: sampleQuiz,
      responses: [{ question_id: 'q1', submitted: 'A' }],
      model: 'g-model',
    }),
  ]
  return { calls: adapter.calls, genOuts, gradeOuts }
}

async function runRagQa() {
  const chunkCases = [
    ['A short doc.', { maxChars: 1000 }],
    ['', { maxChars: 10 }],
    ['abcdefghijklmnopqrstuvwxyz0123456789', { maxChars: 10, overlap: 3 }],
    ['A'.repeat(700) + '\n\n' + 'B'.repeat(700), { maxChars: 1000, overlap: 50 }],
    ['Sentence one. Sentence two. Sentence three. '.repeat(5), { maxChars: 60, overlap: 10 }],
    [
      'A'.repeat(50) + '\n\n' + 'B'.repeat(50) + '. ' + 'C'.repeat(100),
      { maxChars: 150, overlap: 10, preferParagraphs: false },
    ],
    ['a'.repeat(30), { maxChars: 10, overlap: 20 }],
    ['   \n\n   '.repeat(20), { maxChars: 30, overlap: 5 }],
  ].map(([text, opts]) => ({ text, opts, chunks: ragQa.chunkText(text, opts) }))

  const embedCalls = { docs: [], queries: [] }
  const vectorCalls = { upserts: [], deletes: [], queries: [] }
  const queryReplies = [
    [
      { score: 0.95, record: { id: 'doc::0', content: 'hello', metadata: { source: 's' } } },
      { score: 0.42, record: { id: 'doc::1', content: null } },
    ],
    [],
    [
      { score: 1, record: { id: 'a::0', content: 'cats are felines.' } },
      { score: 0.9, record: { id: 'b::0', content: 'dogs are canines.' } },
    ],
    [{ score: 1, record: { id: 'a::0', content: 'a'.repeat(80) } }],
  ]
  let qIdx = 0
  embeddingsCore.setProvider({
    async embedDocuments(texts) {
      embedCalls.docs.push(texts)
      return texts.map((t, i) => [i + 1, t.length])
    },
    async embedQuery(q) {
      embedCalls.queries.push(q)
      return [0.5, q.length]
    },
  })
  vectorCore.setProvider({
    async upsert(args) {
      vectorCalls.upserts.push(args)
    },
    async delete(args) {
      vectorCalls.deletes.push(args)
    },
    async query(args) {
      vectorCalls.queries.push(args)
      return queryReplies[qIdx++]
    },
  })

  const chatAdapter = makeChatAdapter([
    [
      { type: 'text', content: 'Part-A. ' },
      { type: 'tool_use', name: 'x' },
      { type: 'text', content: 'Part-B.' },
    ],
    [{ type: 'text', content: 'custom-ans' }],
  ])
  aiCore.setProvider(chatAdapter.provider)

  const indexed = await ragQa.indexDocument({
    collection: 'docs',
    documentId: 'd-9',
    text: 'a'.repeat(25),
    metadata: { source: 'manual' },
    chunking: { maxChars: 10, overlap: 2 },
  })
  const indexedEmpty = await ragQa.indexDocument({
    collection: 'docs',
    documentId: 'empty',
    text: '   \n\n   '.repeat(10),
    chunking: { maxChars: 20, overlap: 2 },
  })
  await ragQa.deleteDocument({ collection: 'docs', documentId: 'd-7', maxChunks: 4 })
  const retrieved = await ragQa.retrieve({
    collection: 'docs',
    query: 'hello?',
    topK: 3,
    filter: [{ field: 'source', operator: 'eq', value: 'manual' }],
  })
  const ansEmpty = await ragQa.answerQuestion({ collection: 'docs', question: 'unknown?' })
  const ansGrounded = await ragQa.answerQuestion({
    collection: 'docs',
    question: 'what are cats and dogs?',
  })
  const ansCustom = await ragQa.answerQuestion({
    collection: 'docs',
    question: 'q',
    topK: 8,
    promptTemplate: 'CTX={{CONTEXT}}\nQ={{QUESTION}}',
    temperature: 0.7,
    model: 'rag-model',
  })

  return {
    chunkCases,
    embedCalls,
    vectorCalls,
    chatCalls: chatAdapter.calls,
    indexed,
    indexedEmpty,
    retrieved,
    ansEmpty,
    ansGrounded,
    ansCustom,
  }
}

async function runWorkflowEngine() {
  const ctx = {
    user: { role: 'admin', age: 30 },
    active: true,
    zero: 0,
    empty: '',
    nil: null,
    list: [10, 20],
    arr: [],
    obj: {},
    str: 'abc',
  }
  const evalExpressions = [
    '$.user.role === "admin"',
    '$.user.age >= 18 && $.active',
    '$.user.age < 18 || $.list[1] === 20',
    '!$.active',
    '($.user.age > 40) === false',
    '$.nope.deep.bad',
    '$.nope === undefined',
    '$.nope == null',
    '$.nil === null',
    '$.nil === undefined',
    '$.zero',
    '$.empty',
    '$.arr',
    '$.obj',
    '$.str[1] === "b"',
    '$.list.length === 2',
    '-$.user.age === -30',
    "$.user.role === 'admin'",
    '"a\\nb" === "a\\nb"',
    '$.constructor',
    '$.__proto__',
    '$.prototype',
    '$.user.role.toUpperCase()',
    '$.a = 1',
    '1 + 1',
    '"unterminated',
    '$.active true',
  ].map((expr) => ({ expr, result: workflowEngine.safeEvaluateCondition(expr, ctx) }))

  const httpCalls = []
  const httpReplies = [
    {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      data: { id: 7 },
    },
    { status: 201, statusText: 'Created', headers: {}, data: null },
    { throwMsg: 'HTTP 404: Not Found' },
  ]
  let hIdx = 0
  httpCore.setClient({
    async request(url, options) {
      httpCalls.push({ url, options })
      const r = httpReplies[hIdx++]
      if (r.throwMsg) throw new Error(r.throwMsg)
      return r
    },
  })

  const actionCalls = []
  const engine = workflowEngine.createWorkflowEngine({
    triggers: {
      ok: async (c) => ({ derived: (c.x ?? 0) + 1 }),
      boom: () => {
        throw new Error('trigger boom')
      },
    },
    actions: {
      send: async (params) => {
        actionCalls.push(params)
        return { sent: true, id: 42 }
      },
      fail: async () => {
        throw new Error('action boom')
      },
    },
  })

  unbondAll('ai')
  const runs = []
  runs.push(await engine.execute({ trigger: 'nope', steps: [] }))
  runs.push(await engine.execute({ trigger: 'boom', steps: [] }))
  runs.push(
    await engine.execute({
      trigger: 'ok',
      triggerInput: { x: 5, name: 'Alice', token: 'tok' },
      steps: [
        { type: 'condition', expression: '$.derived === 6' },
        { type: 'delay', ms: 1 },
        {
          type: 'action',
          action: 'send',
          params: { msg: 'Hi ${$.name}', nested: { tags: ['u-${$.x}', '${$.missing.deep}'] } },
          output: 'res.out',
        },
        { type: 'http', url: 'https://api.test/items/${$.x}', output: 'item' },
        {
          type: 'http',
          method: 'POST',
          url: 'https://api.test/post',
          headers: { Authorization: 'Bearer ${$.token}' },
          params: { q: '${$.name}' },
          body: { n: '${$.derived}' },
        },
      ],
    }),
  )
  // Condition false short-circuit
  runs.push(
    await engine.execute({
      trigger: 'ok',
      triggerInput: { x: 1 },
      steps: [
        { type: 'condition', expression: '$.x > 10' },
        { type: 'action', action: 'send' },
      ],
    }),
  )
  // Unknown action & failing action & failing http & unbonded AI & unsupported step
  runs.push(
    await engine.execute({
      trigger: 'ok',
      steps: [
        { type: 'action', action: 'missing' },
        { type: 'action', action: 'send' },
      ],
    }),
  )
  runs.push(await engine.execute({ trigger: 'ok', steps: [{ type: 'action', action: 'fail' }] }))
  runs.push(
    await engine.execute({ trigger: 'ok', steps: [{ type: 'http', url: 'https://api.test/404' }] }),
  )
  runs.push(
    await engine.execute({
      trigger: 'ok',
      steps: [{ type: 'ai_prompt', prompt: 'hi', output: 'ans' }],
    }),
  )
  runs.push(await engine.execute({ trigger: 'ok', steps: [{ type: 'bogus' }] }))

  // Bonded AI prompt step
  const aiAdapter = makeChatAdapter([[{ type: 'text', content: 'Hi Alice' }]])
  aiCore.setProvider(aiAdapter.provider)
  runs.push(
    await engine.execute({
      trigger: 'ok',
      triggerInput: { name: 'Alice' },
      steps: [{ type: 'ai_prompt', prompt: 'Greet ${$.name}', output: 'message' }],
    }),
  )

  // allowUnsafeConditionEval + custom conditionEvaluator
  const unsafeEngine = workflowEngine.createWorkflowEngine({
    triggers: { t: async () => ({ a: 1, b: 2 }) },
    actions: {},
    allowUnsafeConditionEval: true,
  })
  runs.push(
    await unsafeEngine.execute({
      trigger: 't',
      steps: [{ type: 'condition', expression: '$.a + $.b === 3' }],
    }),
  )

  const customEvalCalls = []
  const customEngine = workflowEngine.createWorkflowEngine({
    triggers: { t: async () => ({ x: 1 }) },
    actions: {},
    conditionEvaluator: (expr, c) => {
      customEvalCalls.push({ expr, ctx: { ...c } })
      return true
    },
  })
  runs.push(
    await customEngine.execute({
      trigger: 't',
      steps: [{ type: 'condition', expression: 'anything' }],
    }),
  )

  return {
    evalExpressions,
    httpCalls,
    actionCalls,
    aiCalls: aiAdapter.calls,
    customEvalCalls,
    runs,
  }
}

const out = {
  documentExtraction: await runDocExtraction(),
  emailComposer: await runEmailComposer(),
  imageGenerationPipeline: await runImageGenPipeline(),
  moderationPipeline: await runModerationPipeline(),
  quizGeneration: await runQuizGeneration(),
  ragQa: await runRagQa(),
  workflowEngine: await runWorkflowEngine(),
}
console.log(JSON.stringify(out))
