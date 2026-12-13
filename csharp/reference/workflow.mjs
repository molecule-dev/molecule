import { createWorkflowEngine, safeEvaluateCondition } from '@molecule/api-ai-workflow-engine'
import { setClient } from '@molecule/api-http'
import { setProvider } from '@molecule/api-ai'

const ctx = {
  ok: true,
  count: 3,
  items: ['a', 'b'],
  nested: { key: '3' },
  empty: null,
  name: 'alice',
  a: 1,
  b: 2,
  escaped: "a\nb\tc\r'\\",
}
const examples = []
const terms = [
  '$.count',
  '$.nested.key',
  '$.ok',
  '$.items[0]',
  '$.empty',
  '$.missing',
  'false',
  'true',
  'null',
  'undefined',
  '-1',
  '3',
  '"a"',
]
for (const a of terms)
  for (const b of terms)
    for (const op of ['==', '===', '!=', '!==', '>', '>=', '<', '<=', '&&', '||']) {
      const expression = a + ' ' + op + ' ' + b
      examples.push([expression, safeEvaluateCondition(expression, ctx)])
    }
for (const expression of [
  'bad',
  '$.ok && !($.count < 2)',
  '$.items.length === 2',
  '$.items[1] === "b"',
  '$.nested["key"] === "3"',
  'null == undefined',
  '$.count + 1',
  '$.missing.any',
  '!false && (true || false)',
  '$.__proto__',
  '$.constructor',
  '$.prototype',
  '$["constructor"]',
  '$.items["__proto__"]',
  '$.nested.constructor',
  '$.name.toUpperCase()',
  '$.a = 1',
  '1 + 1',
  '',
  '   ',
  '"unterminated',
  `'a\\nb\\tc\\r\\'\\\\' === $.escaped`,
  '"a\\nb\\tc\\r\'\\\\" === $.escaped',
  '$.name.length === 5',
  '$.name[0] === "a"',
])
  examples.push([expression, safeEvaluateCondition(expression, ctx)])

const trigger = 'start'
const input = { trigger, triggerInput: { id: 'abc', items: ['x', 'y'], empty: null } }
const ai = { type: 'ai_prompt', prompt: 'hello ${$.id}', output: 'data.answer' }
const defs = [
  { trigger: 'missing', steps: [] },
  { trigger: 'fail', steps: [] },
  { ...input, steps: [ai] },
  { ...input, steps: [{ type: 'condition', expression: 'false' }, ai] },
  { ...input, steps: [{ type: 'action', action: 'missing' }] },
  { ...input, steps: [{ type: 'bad' }] },
  {
    ...input,
    steps: [
      { type: 'delay', ms: 1 },
      { type: 'condition', expression: '$.count > 1' },
      {
        type: 'action',
        action: 'echo',
        params: {
          data: [
            '${$.id}',
            '${$.id.length}',
            '${$.items.length}',
            '${$.items.0}',
            '${$.empty}',
            '${$.absent}',
            '${$.count}',
          ],
        },
        output: 'nested.result',
      },
      ai,
      {
        type: 'http',
        url: 'https://example.invalid/${$.id}',
        method: 'POST',
        body: { input: '${$.data.answer}' },
        output: 'result',
      },
    ],
  },
  // Throwing action step halts before subsequent steps
  {
    ...input,
    steps: [
      { type: 'action', action: 'boom' },
      { type: 'action', action: 'echo', params: { never: true }, output: 'never' },
    ],
  },
  // Action with omitted output leaves context unchanged
  {
    ...input,
    steps: [{ type: 'action', action: 'echo', params: { val: '${$.id}' } }],
  },
  // HTTP default GET + templated headers/params + omitted output
  {
    ...input,
    steps: [
      {
        type: 'http',
        url: 'https://example.invalid/get/${$.id}',
        headers: { Authorization: 'Bearer ${$.id}', 'X-Len': '${$.id.length}' },
        params: { q: '${$.items.0}', n: '${$.count}' },
      },
      {
        type: 'http',
        url: 'https://example.invalid/get/${$.id}',
        headers: { Authorization: 'Bearer ${$.id}' },
        params: { q: '${$.items.0}' },
        output: 'getRes',
      },
    ],
  },
  // HTTP non-2xx error halts run with errored trace
  {
    ...input,
    steps: [
      { type: 'http', url: 'https://example.invalid/fail-404' },
      { type: 'action', action: 'echo', output: 'afterError' },
    ],
  },
]

const engine = createWorkflowEngine({
  triggers: {
    start: () => ({ count: 2 }),
    fail: () => {
      throw new Error('failed')
    },
  },
  actions: {
    echo: (params) => params,
    boom: () => {
      throw new Error('action exploded')
    },
  },
})

setClient({
  request: async (url, options) => {
    if (url.includes('fail-404')) {
      throw new Error('HTTP 404: Not Found')
    }
    return {
      status: 200,
      statusText: 'OK',
      headers: { 'x-test': '1' },
      data: { url, options },
    }
  },
})

const runs = []
for (const [i, definition] of defs.entries()) {
  if (i === 3) {
    setProvider({
      name: 'fixture',
      async *chat(opts) {
        const text = String(opts.messages[0].content)
        yield { type: 'thinking', content: 'ignored' }
        yield { type: 'text', content: text.slice(0, 5) }
        yield { type: 'text', content: text.slice(5) }
        yield { type: 'done', usage: { inputTokens: 1, outputTokens: 2 } }
      },
    })
  }
  runs.push([definition, await engine.execute(definition)])
}

// Trust-boundary runs: safe default vs allowUnsafeConditionEval vs custom conditionEvaluator
const trustDef = {
  trigger: 't',
  steps: [{ type: 'condition', expression: '$.a + $.b === 3' }],
}
const methodDef = {
  trigger: 't',
  steps: [{ type: 'condition', expression: '$.name.toUpperCase() === "ALICE"' }],
}
const customDef = {
  trigger: 't',
  steps: [{ type: 'condition', expression: 'anything at all' }],
}
const tTriggers = { t: () => ({ a: 1, b: 2, name: 'alice' }) }
const safeEngine = createWorkflowEngine({ triggers: tTriggers, actions: {} })
const unsafeEngine = createWorkflowEngine({
  triggers: tTriggers,
  actions: {},
  allowUnsafeConditionEval: true,
})
const customEngine = createWorkflowEngine({
  triggers: tTriggers,
  actions: {},
  allowUnsafeConditionEval: true,
  conditionEvaluator: (expr, c) => expr === 'anything at all' && c.a === 1,
})

const trustRuns = [
  ['safe-arith', trustDef, await safeEngine.execute(trustDef)],
  ['unsafe-arith', trustDef, await unsafeEngine.execute(trustDef)],
  ['safe-method', methodDef, await safeEngine.execute(methodDef)],
  ['unsafe-method', methodDef, await unsafeEngine.execute(methodDef)],
  ['custom-eval', customDef, await customEngine.execute(customDef)],
]

console.log(JSON.stringify({ ctx, examples, runs, trustRuns }))
