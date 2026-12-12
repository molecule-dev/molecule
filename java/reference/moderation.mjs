import { setProvider } from '@molecule/api-ai'
import { setLogger } from '@molecule/api-logger'
import { setStore } from '@molecule/api-database'
import { moderate, DEFAULT_POLICY } from '@molecule/api-ai-moderation-pipeline'
const examples = []
let calls, logs, rows, input, failAudit
setProvider({
  name: 'fixture',
  async *chat(params) {
    calls.push(params)
    if (input === null) yield { type: 'error', message: 'unavailable' }
    else yield { type: 'text', content: input }
  },
})
setLogger({ error: (msg) => logs.push(['error', msg]), warn: (msg) => logs.push(['warn', msg]) })
setStore({
  create: async (table, data) => {
    if (failAudit) throw new Error('private')
    rows.push([table, data])
  },
})
for (const [text, options, broken] of [
  [
    '{"scores":{"spam":0.9,"hate":0.85,"safe":-1},"reasoning":"flag"}',
    { ownerId: 'owner', resource: { type: 'comment', id: 'id' } },
  ],
  ['{"scores":{"spam":0.9}}', { audit: false }],
  ['{"scores":{"safe":1.1}}', { content: 'x'.repeat(499) + '🌐' }],
  ['{"scores":{"pii":0.7}}', { policy: { thresholds: { pii: 0.7 }, action: 'redact' } }],
  ['invalid', {}],
  [null, { policy: { thresholds: {}, action: 'flag', onError: 'block' } }],
  ['{"scores":{"other":0.1}}', { policy: { thresholds: {}, action: 'block', onError: 'allow' } }],
  ['{"scores":{"spam":"0.4"}}', {}, true],
]) {
  input = text
  calls = []
  logs = []
  rows = []
  failAudit = !!broken
  const opts = { content: 'example $&', ...options }
  const decision = await moderate(opts)
  examples.push({ opts, text, decision, calls, logs, rows, failAudit })
}
console.log(JSON.stringify({ policy: DEFAULT_POLICY, examples }))
