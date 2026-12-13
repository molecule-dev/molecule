import { setProvider } from '@molecule/api-ai'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import { moderate, DEFAULT_POLICY } from '@molecule/api-ai-moderation-pipeline'
const logs = [],
  calls = [],
  rows = [],
  results = []
bond('logger', { error: (m) => logs.push(m), warn: (m) => logs.push(m) })
setStore({
  create: async (table, row) => {
    rows.push([table, row])
    if (row.resource_id === 'failed') throw new Error('test')
  },
})
const replies = [
  '{"scores":{"spam":0.9,"pii":0.95},"reasoning":"flag"}',
  '{"scores":{"safe":2,"spam":-1,"pii":"bad"},"reasoning":42}',
  '{"scores":{"spam":"0.4"}}',
  '{"scores":{"unknown":1}}',
  'bad',
  null,
  'thrown',
]
for (const [i, raw] of replies.entries()) {
  setProvider({
    name: 'fixture',
    async *chat(opts) {
      calls.push(opts)
      if (raw === null) yield { type: 'error' }
      else if (raw === 'thrown') throw new Error('failed')
      else yield { type: 'text', content: raw }
    },
  })
  const options = {
    content: i === 0 ? 'x'.repeat(499) + '🌱' : 'sample $&',
    ownerId: 'owner',
    resource: { type: 'test', id: i === 2 ? 'failed' : '1' },
    audit: i !== 4,
  }
  if (i === 2) options.policy = { thresholds: { spam: 0.4 }, action: 'block' }
  if (i === 5) options.policy = { thresholds: {}, action: 'block', onError: 'allow' }
  const result = await moderate(options)
  results.push({ raw, options, result })
}
console.log(JSON.stringify({ policy: DEFAULT_POLICY, results, logs, calls, rows }))
