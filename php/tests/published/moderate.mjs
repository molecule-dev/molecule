import { setProvider } from '@molecule/api-ai'
import { setStore } from '@molecule/api-database'
import { moderate, DEFAULT_POLICY } from '@molecule/api-ai-moderation-pipeline'
import { setLogger } from '@molecule/api-logger'
let calls, rows, answer
setLogger({ error() {}, warn() {} })
setProvider('test', {
  async *chat(params) {
    calls.push(params)
    if (answer === null) {
      yield { type: 'error', message: 'private' }
      return
    }
    yield { type: 'text', content: answer }
  },
})
setStore({
  async create(table, data) {
    rows.push([table, data])
    return { data, affected: 1 }
  },
})
const cases = []
for (const [text, opts] of [
  ['{"scores":{"safe":0.4}}', {}],
  [
    '{"scores":{"spam":0.9,"hate":0.95,"pii":2},"reasoning":"test"}',
    { content: 'a'.repeat(499) + '😃', ownerId: 'u', resource: { type: 'post', id: 'p' } },
  ],
  ['prefix {"scores":{"hate":0.7}} suffix', { audit: false }],
  [
    '```json\n{"scores":{"hate":-1,"spam":"0.6"}}\n```',
    { policy: { action: 'block', thresholds: { spam: 0.6 } } },
  ],
  ['{"scores":{"unknown":0}}', {}],
  ['{"scores":[]}', {}],
  ['bad', { policy: { thresholds: {}, action: 'allow', onError: 'block' } }],
  [null, { policy: { thresholds: {}, action: 'flag', onError: 'allow' } }],
]) {
  answer = text
  rows = []
  calls = []
  const input = { content: 'Example $&', ...opts }
  const result = await moderate(input)
  cases.push({ input, answer, calls, rows, result })
}
console.log(JSON.stringify({ cases, policy: DEFAULT_POLICY }))
