import { setProvider } from '@molecule/api-ai'
import { setStore } from '@molecule/api-database'
import { bond } from '@molecule/api-bond'
import { moderate, DEFAULT_POLICY } from '@molecule/api-ai-moderation-pipeline'
const noop = () => {}
bond('logger', { debug: noop, error: noop, warn: noop, info: noop })
let row
setStore({
  async create(table, data) {
    row.audit = { table, data }
    return { data, affected: 1 }
  },
})
setProvider({
  async *chat(p) {
    row.prompt = p
    if (row.reply === 'failed') yield { type: 'error', message: 'private detail' }
    else if (row.reply === 'exception') throw new Error('private detail')
    else {
      yield { type: 'text', content: row.reply.slice(0, 5) }
      yield { type: 'text', content: row.reply.slice(5) }
    }
  },
})
const cases = []
const custom = {
  thresholds: { spam: 0.6, pii: 0.6 },
  action: 'block',
  defaultAction: 'flag',
  onError: 'allow',
}
for (const [i, reply] of [
  '{"scores":{},"reasoning":42}',
  '{"scores":{"spam":0.95,"pii":0.94},"reasoning":"example"}',
  '{"scores":{"spam":0.8,"pii":0.8}}',
  '{"scores":{"safe":1,"hate":-1,"violence":2,"spam":"0.9","sexual":false}}',
  '{"scores":{"unknown":1}}',
  'bad',
  'failed',
  'exception',
  '{"scores":[]}',
  '{"scores":{"hate":0.7}}',
].entries()) {
  for (const policy of [undefined, custom]) {
    row = {
      reply,
      policy,
      content: i === 1 ? 'a'.repeat(499) + '🌱' : 'Sample $&',
      audit: null,
      enabled: i !== 9,
    }
    row.result = await moderate({
      content: row.content,
      policy,
      ownerId: 'owner',
      resource: { type: 'note', id: 'doc' },
      audit: i !== 9,
    })
    cases.push(row)
  }
}
console.log(JSON.stringify({ cases, policy: DEFAULT_POLICY }))
