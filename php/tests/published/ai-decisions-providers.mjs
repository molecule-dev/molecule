import { bond as bondGlobal } from '@molecule/api-bond'
import { createProvider as createLlm, extractJsonObject } from '@molecule/api-ai-decisions-llm'
import { createProvider as createIntern } from '@molecule/api-ai-decisions-intern-decision'
import { createProvider as createJeff } from '@molecule/api-ai-decisions-jeff'
import { createProvider as createJev } from '@molecule/api-ai-decisions-jev'
import { createProvider as createKev } from '@molecule/api-ai-decisions-kev'
import { createProvider as createLaya } from '@molecule/api-ai-decisions-laya'
import { createProvider as createLiquidD1 } from '@molecule/api-ai-decisions-liquid-d1'

const realSetTimeout = globalThis.setTimeout
const runCatch = async (fn) => {
  try {
    return { ok: true, value: await fn() }
  } catch (e) {
    return { ok: false, message: e.message, status: e.status ?? null }
  }
}

const sampleQuestions = {
  urgent: {
    type: 'yesNo',
    instructions: 'Is this urgent?',
    criteria: { yes: 'Needs immediate action', no: 'Can wait' },
  },
  route: {
    type: 'choice',
    instructions: 'Pick queue',
    criteria: { billing: 'Payment issue', tech: 'Bug report' },
  },
  quality: { type: 'score', instructions: 'Rate clarity', criteria: ['Poor', 'Fair', 'Great'] },
}

const sampleWireResponse = {
  model: 'wire-model-1',
  answers: {
    urgent: { noul: 0.85 },
    route: { choice: 'tech', probabilities: { billing: 0.2, tech: 0.8 } },
    quality: { score: 1.7, probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 } },
  },
  usage: { input_tokens: 42, output_tokens: 11 },
}

const mockHttpRun = async (replies, fn) => {
  const requests = []
  const delays = []
  const queue = [...replies]
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (typeof ms === 'number' && ms > 0) delays.push(ms)
    return realSetTimeout(cb, 0, ...args)
  }
  globalThis.fetch = async (url, init = {}) => {
    requests.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : null,
    })
    const rep = queue.shift()
    if (!rep) throw new Error('No mock reply')
    return new Response(rep.raw ?? JSON.stringify(rep.json), {
      status: rep.status ?? 200,
      headers: rep.headers ?? { 'content-type': 'application/json' },
    })
  }
  try {
    const result = await runCatch(fn)
    return { result, requests, delays }
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

const out = {}

// 1. ai-decisions-llm
{
  const extracted = {
    plain: extractJsonObject('{"a":1}'),
    fenced: extractJsonObject('Here you go:\n```json\n{"x":"a\\"b{c}"}\n```\nThanks'),
    nested: extractJsonObject('prefix {"a":{"b":2}} suffix'),
    none: extractJsonObject('no json here'),
  }
  const chatCalls = []
  let nextReply = { text: '{}', usage: null, error: null }
  const makeAi = (tag) => ({
    name: tag,
    async *chat(params) {
      chatCalls.push({ tag, params })
      if (nextReply.error) {
        yield { type: 'error', message: nextReply.error }
        return
      }
      if (nextReply.text) yield { type: 'text', content: nextReply.text }
      if (nextReply.usage) yield { type: 'done', usage: nextReply.usage }
    },
  })
  bondGlobal('ai', makeAi('default-ai'))
  bondGlobal('ai', 'named-ai', makeAi('named-ai'))

  const llmDefault = createLlm({ model: 'cfg-model', temperature: 0 })
  const llmNamed = createLlm({ aiProvider: 'named-ai' })
  const llmMissing = createLlm({ aiProvider: 'absent-ai' })
  const llmDirect = createLlm({ aiProvider: makeAi('direct-ai') })

  const cases = {}
  cases.name = llmDefault.name
  cases.noState = await runCatch(() => llmDefault.decide({ questions: sampleQuestions }))
  cases.noQuestions = await runCatch(() => llmDefault.decide({ state: 'hello', questions: {} }))
  cases.missingNamedAi = await runCatch(() =>
    llmMissing.decide({ state: 'hello', questions: sampleQuestions }),
  )

  nextReply = {
    text: '```json\n{"urgent":{"probability":0.8},"route":{"probabilities":{"billing":0.1,"tech":0.3}},"quality":{"probabilities":[0,0,0]}}\n```',
    usage: { inputTokens: 100, outputTokens: 25 },
    error: null,
  }
  cases.fullWithImages = await runCatch(() =>
    llmDefault.decide({
      state: { ticket: 'broken button' },
      images: [{ mimeType: 'image/png', data: 'AQID' }],
      questions: sampleQuestions,
      minConfidence: 0.78,
    }),
  )

  nextReply = {
    text: '{"urgent":{"probability":0.2}}',
    usage: null,
    error: null,
  }
  cases.namedAiOverrideModel = await runCatch(() =>
    llmNamed.decide({
      state: 'plain string state',
      model: 'override-model',
      questions: { urgent: { type: 'yesNo', instructions: 'Urgent?' } },
    }),
  )

  nextReply = { text: '{"urgent":{"probability":0.9}}', usage: null, error: null }
  cases.directAi = await runCatch(() =>
    llmDirect.decide({
      state: 'direct state',
      questions: { urgent: { type: 'yesNo', instructions: 'Urgent?' } },
    }),
  )

  nextReply = { text: 'not valid json at all', usage: null, error: null }
  cases.badJson = await runCatch(() =>
    llmDefault.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: 'y?' } } }),
  )

  nextReply = { text: '{}', usage: null, error: null }
  cases.missingAnswer = await runCatch(() =>
    llmDefault.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: 'y?' } } }),
  )

  nextReply = { text: '{"q":{}}', usage: null, error: null }
  cases.missingProb = await runCatch(() =>
    llmDefault.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: 'y?' } } }),
  )

  nextReply = { text: '', usage: null, error: 'upstream 500' }
  cases.providerError = await runCatch(() =>
    llmDefault.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: 'y?' } } }),
  )

  out.llm = { extracted, cases, chatCalls }
}

// 2. ai-decisions-intern-decision
{
  const p = createIntern({
    baseUrl: 'https://intern.invalid/',
    apiKey: 'int-key',
    headers: () => ({ 'x-trace': 't1' }),
  })
  const cases = {}
  cases.name = p.name
  cases.noState = await runCatch(() => p.decide({ questions: sampleQuestions }))
  cases.noQuestions = await runCatch(() => p.decide({ state: 'x', questions: {} }))
  const tooManyQ = {}
  for (let i = 0; i < 17; i++) tooManyQ['q' + i] = { type: 'yesNo', instructions: 'ok?' }
  cases.tooManyQuestions = await runCatch(() => p.decide({ state: 'x', questions: tooManyQ }))
  cases.zeroOptions = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { c: { type: 'choice', instructions: 'pick', criteria: {} } },
    }),
  )
  cases.tooManyImages = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: Array.from({ length: 9 }, () => ({ mimeType: 'image/png', data: 'AQID' })),
    }),
  )
  cases.badMime = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/bmp', data: 'AQID' }],
    }),
  )
  cases.emptyImg = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/png', data: '' }],
    }),
  )
  cases.successWithRetry = await mockHttpRun(
    [
      { status: 429, headers: { 'retry-after': '1' }, json: { detail: 'slow down' } },
      { status: 200, json: sampleWireResponse },
    ],
    () =>
      p.decide({
        state: 'refund please',
        questions: sampleQuestions,
        images: [{ mimeType: 'image/png', data: 'AQID' }],
        minConfidence: 0.82,
      }),
  )
  cases.errorDetail = await mockHttpRun([{ status: 422, json: { detail: 'invalid schema' } }], () =>
    p.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: '?' } } }),
  )
  out.internDecision = cases
}

// 3. ai-decisions-jeff
{
  const p = createJeff({
    baseUrl: 'https://jeff.invalid/',
    apiKey: 'jeff-key',
    maxOptions: 2,
    headers: () => ({ 'x-env': 'test' }),
  })
  const cases = {}
  cases.name = p.name
  cases.tooManyChoices = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { c: { type: 'choice', instructions: 'p', criteria: { a: '1', b: '2', c: '3' } } },
    }),
  )
  cases.tooFewScores = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { s: { type: 'score', instructions: 'r', criteria: ['only one'] } },
    }),
  )
  cases.tooManyImages = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: Array.from({ length: 5 }, () => ({ mimeType: 'image/png', data: 'AQID' })),
    }),
  )
  cases.badMime = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/gif', data: 'AQID' }],
    }),
  )
  cases.successWithImages = await mockHttpRun(
    [
      { status: 503, json: { error: { message: 'busy' } } },
      { status: 200, json: sampleWireResponse },
    ],
    () =>
      p.decide({
        state: { text: 'invoice' },
        questions: sampleQuestions,
        images: [{ mimeType: 'image/webp', data: 'AQID' }],
        model: 'jeff-custom',
      }),
  )
  cases.errorResp = await mockHttpRun(
    [{ status: 400, json: { error: { message: 'bad model' } } }],
    () => p.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: '?' } } }),
  )
  out.jeff = cases
}

// 4. ai-decisions-jev
{
  const noKey = createJev({ baseUrl: 'https://jev.invalid', apiKey: '' })
  const p = createJev({
    baseUrl: 'https://jev.invalid/',
    apiKey: 'jev-key',
    model: 'jev-2',
    headers: () => ({ 'x-client': 'mol' }),
  })
  const cases = {}
  cases.name = p.name
  cases.noKey = await runCatch(() =>
    noKey.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: '?' } } }),
  )
  cases.imagesRejected = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    }),
  )
  cases.success = await mockHttpRun([{ status: 200, json: sampleWireResponse }], () =>
    p.decide({ state: 'jev state', questions: sampleQuestions, minConfidence: 0.75 }),
  )
  cases.errorResp = await mockHttpRun([{ status: 401, json: { detail: 'bad token' } }], () =>
    p.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: '?' } } }),
  )
  out.jev = cases
}

// 5. ai-decisions-kev
{
  const p = createKev({
    baseUrl: 'https://kev.invalid/',
    apiKey: 'kev-key',
    maxOptions: 3,
    headers: () => ({ 'x-k': '1' }),
  })
  const cases = {}
  cases.name = p.name
  cases.imagesRejected = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    }),
  )
  cases.tooManyChoices = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: {
        c: { type: 'choice', instructions: 'p', criteria: { a: '1', b: '2', c: '3', d: '4' } },
      },
    }),
  )
  cases.tooManyScores = await runCatch(() =>
    p.decide({
      state: 'x',
      questions: { s: { type: 'score', instructions: 'r', criteria: ['0', '1', '2', '3'] } },
    }),
  )
  cases.success = await mockHttpRun([{ status: 200, json: sampleWireResponse }], () =>
    p.decide({ state: 'kev state', questions: sampleQuestions }),
  )
  out.kev = cases
}

// 6. ai-decisions-laya
{
  const pNoModel = createLaya({ baseUrl: 'https://laya.invalid/', apiKey: 'laya-key' })
  const pWithModel = createLaya({
    baseUrl: 'https://laya.invalid/',
    model: 'laya-v1',
    headers: () => ({ 'x-laya': 'ok' }),
  })
  const cases = {}
  cases.name = pNoModel.name
  cases.imagesRejected = await runCatch(() =>
    pNoModel.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    }),
  )
  cases.noModelSuccess = await mockHttpRun([{ status: 200, json: sampleWireResponse }], () =>
    pNoModel.decide({ state: 'laya state', questions: sampleQuestions }),
  )
  cases.withModelSuccess = await mockHttpRun([{ status: 200, json: sampleWireResponse }], () =>
    pWithModel.decide({ state: 'laya state 2', questions: sampleQuestions }),
  )
  out.laya = cases
}

// 7. ai-decisions-liquid-d1
{
  const noKeyHosted = createLiquidD1({ baseUrl: 'https://liquid.invalid', apiKey: '' })
  const hosted = createLiquidD1({
    baseUrl: 'https://liquid.invalid/',
    apiKey: 'liq-key',
    headers: () => ({ 'x-liq': '1' }),
  })
  const selfHosted = createLiquidD1({
    decisionsUrl: 'http://127.0.0.1:8081/',
    model: 'd1-3b',
  })
  const cases = {}
  cases.name = hosted.name
  cases.noKeyHosted = await runCatch(() =>
    noKeyHosted.decide({ state: 'x', questions: { q: { type: 'yesNo', instructions: '?' } } }),
  )
  cases.freeModelWithImages = await runCatch(() =>
    hosted.decide({
      state: 'x',
      model: 'd1:free',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/png', data: 'AQID' }],
    }),
  )
  cases.scoreTooFew = await runCatch(() =>
    hosted.decide({
      state: 'x',
      questions: { s: { type: 'score', instructions: 'r', criteria: ['one'] } },
    }),
  )
  cases.tooManyImages = await runCatch(() =>
    hosted.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: Array.from({ length: 9 }, () => ({ mimeType: 'image/png', data: 'AQID' })),
    }),
  )
  cases.badMime = await runCatch(() =>
    hosted.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/svg+xml', data: 'AQID' }],
    }),
  )
  cases.emptyImgData = await runCatch(() =>
    hosted.decide({
      state: 'x',
      questions: { q: { type: 'yesNo', instructions: '?' } },
      images: [{ mimeType: 'image/png', data: '' }],
    }),
  )
  cases.hostedWithImages = await mockHttpRun([{ status: 200, json: sampleWireResponse }], () =>
    hosted.decide({
      state: 'hosted state',
      questions: sampleQuestions,
      images: [{ mimeType: 'image/jpeg', data: 'AQID' }],
      minConfidence: 0.8,
    }),
  )
  cases.selfHostedNoKey = await mockHttpRun(
    [
      { status: 502, raw: 'bad gateway' },
      { status: 200, json: sampleWireResponse },
    ],
    () => selfHosted.decide({ state: 'local state', questions: sampleQuestions }),
  )
  out.liquidD1 = cases
}

process.stdout.write(JSON.stringify(out))
