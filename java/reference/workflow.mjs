import { createWorkflowEngine, safeEvaluateCondition } from '@molecule/api-ai-workflow-engine'
import { setClient } from '@molecule/api-http'
import { setProvider } from '@molecule/api-ai'
const ctx = {
  name: 'Ann',
  rows: [2, 4, 0],
  active: true,
  index: 1,
  constructor: 'blocked',
  empty: null,
}
const expressions = [
  '$.rows[$.index]===4 && $.active',
  '$.name.length===3',
  '$.name[0]==="A"',
  '$.constructor',
  '$.prototype',
  '$.rows.__proto__',
  '$.empty===null',
  '!($.active && false) && -1<0',
  'true || false && false',
  '$.rows[',
  'bad',
  '$()',
  '$.foo()',
  'null === undefined',
  '1;',
  '',
  " 'a\\nb' === 'a\nb' ",
  '$.missing===undefined',
]
for (const a of [
  'false',
  'true',
  '0',
  '1',
  'null',
  'undefined',
  '"1"',
  '""',
  '"b"',
  '$.rows[0]',
  '$.empty',
  '$.missing',
])
  for (const b of ['true', '"1"', '0', 'null', '$.missing', '"b"'])
    for (const op of ['===', '!==', '==', '!=', '<', '>', '>=', '<=', '&&', '||'])
      expressions.push(a + op + b)
const engine = createWorkflowEngine({
  triggers: {
    start: () => ({ name: 'Ann' }),
    fail: () => {
      throw new Error('trigger failed')
    },
  },
  actions: { save: (p) => p },
})
const runs = []
const execute = async (trigger, ...steps) =>
  runs.push(await engine.execute({ trigger, triggerInput: { id: 5 }, steps }))
const prompt = { type: 'ai_prompt', prompt: 'Hi ${$.name}', output: 'data.text' }
await execute('unknown')
await execute('fail')
await execute('start', prompt)
await execute('start', { type: 'condition', expression: '$.id < 2' }, prompt)
await execute('start', { type: 'action', action: 'missing' })
setProvider({
  async *chat({ messages }) {
    yield { type: 'text', content: messages[0].content }
    yield { type: 'done' }
    yield { type: 'text', content: '!' }
  },
})
setClient({
  request: async (url, options) => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    data: { url, options },
  }),
})
await execute(
  'start',
  { type: 'delay', ms: 1 },
  { type: 'condition', expression: '$.id == 5' },
  prompt,
  {
    type: 'action',
    action: 'save',
    params: { names: ['${$.data.text}', '${$.missing}'] },
    output: 'data.saved',
  },
  {
    type: 'http',
    url: 'https://example.test/${$.id}',
    headers: { name: '${$.name}' },
    params: { x: 1 },
    body: { a: '${$.data.text}' },
    output: 'response',
  },
)
console.log(
  JSON.stringify({
    ctx,
    expressions,
    results: expressions.map((e) => safeEvaluateCondition(e, ctx)),
    runs,
  }),
)
