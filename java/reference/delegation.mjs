import * as bond from '@molecule/api-bond'
import { deepStrictEqual } from 'node:assert/strict'
const out = {}
function attempt(fn) {
  try {
    return fn() ?? true
  } catch (e) {
    return [e.message, e.cause?.message ?? '']
  }
}
for (const [key, methods] of Object.entries({
  'agent-transcript': ['canReadTranscript', 'readTranscript'],
  'document-text': ['extractDocumentText'],
  'text-provenance': ['attributeText'],
  screenshots: ['capture'],
  'instance-leadership': ['isLeader', 'leadershipState', 'acquireLeadership', 'releaseLeadership'],
})) {
  const api = await import('@molecule/api-' + key)
  deepStrictEqual(
    Object.keys(api),
    ['getProvider', 'setProvider', 'hasProvider', ...methods].sort(),
  )
  const rows = (out[key] = [
    api.hasProvider(),
    attempt(api.getProvider),
    attempt(bond.validateBonds),
  ])
  const provider = {}
  api.setProvider(provider)
  rows.push(api.hasProvider(), api.getProvider() === provider, attempt(bond.validateBonds))
  if (key === 'agent-transcript') {
    const input = { text: 'file', fileName: 'x.txt' }
    const session = { format: 'a', harness: 'b', turns: [] }
    api.setProvider({ detect: (x) => x === input, read: (x) => (x === input ? session : null) })
    rows.push(api.canReadTranscript(input), api.readTranscript(input) === session)
  } else if (key === 'document-text') {
    const input = { data: new Uint8Array([128]), password: 'pass' }
    const options = { maxPages: 3, includePages: true }
    api.setProvider({
      extract: async (x, o) => ({
        text: x === input ? 'input' : 'other',
        pages: [],
        pageCount: o === options ? 3 : 0,
        truncated: false,
        pagesOmitted: 0,
      }),
    })
    for (const o of [options, undefined]) {
      const r = await api.extractDocumentText(input, o)
      rows.push(r.text, r.pageCount)
    }
  } else if (key === 'screenshots') {
    const input = { html: '<div/>' }
    const options = { width: 512, height: 512 }
    api.setProvider({
      capture: async (x, o) => Buffer.from([x === input ? 1 : 0, o === options ? 2 : 0]),
    })
    for (const o of [options, undefined]) rows.push([...(await api.capture(input, o))])
  } else if (key === 'text-provenance') {
    const input = { paragraphs: ['abc'], sessions: [], options: { minAiShare: 0.5 } }
    const result = { paragraphs: [], words: 1, aiWords: 0, aiShare: 0, prompts: [] }
    api.setProvider({ attribute: (x) => (x === input ? result : null) })
    rows.push(api.attributeText(input) === result)
  } else {
    bond.unbond(key)
    await api.releaseLeadership()
    rows.push(
      api.isLeader(),
      api.leadershipState(),
      attempt(() => api.acquireLeadership({ onAcquired() {} })),
    )
    let state = 'follower',
      lost
    api.setProvider({
      isLeader: () => state === 'leader',
      state: () => state,
      acquire(o) {
        state = 'leader'
        lost = o.onLost
        o.onAcquired()
      },
      async release() {
        state = 'stopped'
        lost()
      },
    })
    api.acquireLeadership({
      onAcquired: () => rows.push('acquired'),
      onLost: () => rows.push('lost'),
    })
    rows.push(api.isLeader(), api.leadershipState())
    await api.releaseLeadership()
    rows.push(api.isLeader(), api.leadershipState())
  }
  bond.unexpectBond(key)
  bond.reset()
}
const activity = await import('@molecule/api-activity')
const event = { id: 'a', type: 'email', status: 'captured', timestamp: new Date().toISOString() }
const rows = (out.activity = [activity.hasSink(), activity.getSink() === null])
bond.bond('logger', {
  warn: (message, { eventId, eventType, error }) =>
    rows.push(message, eventId, eventType, error.message),
})
await activity.record(event)
const sink = {
  async record(x) {
    rows.push(x === event)
  },
}
activity.setSink(sink)
rows.push(activity.hasSink(), activity.getSink() === sink)
await activity.record(event)
activity.setSink({
  async record() {
    throw Error('offline')
  },
})
await activity.record(event)
console.log(JSON.stringify(out))
