import { createWorkflowEngine, safeEvaluateCondition } from '@molecule/api-ai-workflow-engine'
import { setClient } from '@molecule/api-http'
import { setProvider } from '@molecule/api-ai'
const ctx = { ok: true, count: 3, items: ['a', 'b'], nested: { key: '3' }, empty: null }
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
])
  examples.push([expression, safeEvaluateCondition(expression, ctx)])
const trigger = 'start',
  input = { trigger, triggerInput: { id: 'a' } }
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
        params: { data: ['${$.id}', '${$.absent}', '${$.count}'] },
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
]
const engine = createWorkflowEngine({
  triggers: {
    start: () => ({ count: 2 }),
    fail: () => {
      throw new Error('failed')
    },
  },
  actions: { echo: (params) => params },
})
setClient({
  request: async (url, options) => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    data: { url, options },
  }),
})
const runs = []
for (const [i, definition] of defs.entries()) {
  if (i === 3)
    setProvider({
      name: 'fixture',
      async *chat(opts) {
        yield { type: 'text', content: opts.messages[0].content }
      },
    })
  runs.push([definition, await engine.execute(definition)])
}
console.log(JSON.stringify({ ctx, examples, runs }))
