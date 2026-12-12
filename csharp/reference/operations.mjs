import { bond, validateBonds } from '@molecule/api-bond'
import * as lead from '@molecule/api-instance-leadership'
import * as archive from '@molecule/api-project-archive'
import * as deploy from '@molecule/api-deploy-rollout'
import * as notify from '@molecule/api-notifications'
import assert from 'node:assert/strict'
function missing(fn) {
  try {
    fn()
  } catch (e) {
    return e.message
  }
  throw new Error('expected exception')
}
const output = [
  missing(archive.requireProvider),
  archive.hasProvider(),
  archive.getProvider(),
  archive.hasExternalStateProviders(),
  archive.getExternalStateProvider('x'),
]
assert.throws(validateBonds)
archive.setProvider({ id: 42 })
for (const kind of ['x', 'y', 'x'])
  archive.setExternalStateProvider({ kind, revision: output.push(kind) })
validateBonds()
output.push(
  archive.hasProvider(),
  archive.requireProvider(),
  archive.getProvider(),
  archive.hasExternalStateProviders(),
  [...archive.getExternalStateProviders().values()],
  archive.getExternalStateProvider('x'),
)
await lead.releaseLeadership()
output.push(
  lead.hasProvider(),
  lead.isLeader(),
  lead.leadershipState(),
  missing(lead.getProvider),
  missing(() => lead.acquireLeadership({})),
)
let leader = false
const provider = {
  isLeader: () => leader,
  state: () => (leader ? 'leader' : 'stopped'),
  acquire: (options) => {
    leader = true
    options.onAcquired()
  },
  release: async () => {
    leader = false
  },
}
lead.setProvider(provider)
assert.equal(lead.getProvider(), provider)
lead.acquireLeadership({ onAcquired: () => output.push('acquired') })
output.push(lead.hasProvider(), lead.isLeader(), lead.leadershipState())
await lead.releaseLeadership()
output.push(lead.isLeader(), lead.leadershipState())
output.push(
  deploy.hasProvider(),
  missing(deploy.getProvider),
  missing(() => deploy.runRollout({})),
  missing(() => deploy.runInPlaceRollout({})),
)
const rollout = {
  run: async (opts) => ['run', opts],
  runInPlace: async (opts) => ['inPlace', opts],
}
deploy.setProvider(rollout)
assert.equal(deploy.getProvider(), rollout)
output.push(deploy.hasProvider(), await deploy.runRollout('a'), await deploy.runInPlaceRollout('b'))
const logs = []
bond('logger', { warn: (m) => logs.push(['Warning', m]), error: (m) => logs.push(['Error', m]) })
const message = { subject: 'hi', body: 'text' }
output.push(notify.hasProvider(), notify.getProvider('one'), await notify.notifyAll(message))
for (const name of ['one', 'two', 'three']) {
  const channel = {
    name: 'default',
    send: async (m) => {
      assert.equal(m, message)
      if (name === 'three') throw new Error('offline')
      return name === 'two'
        ? { success: false, error: 'busy' }
        : { success: true, channel: 'foo', sentAt: 'old' }
    },
  }
  notify.setProvider(name, channel)
  assert.equal(notify.getProvider(name), channel)
}
const results = await notify.notifyAll(message)
assert.ok(results[0].sentAt.endsWith('Z'))
assert.equal(new Set(results.map((r) => r.sentAt)).size, 1)
output.push(
  notify.hasProvider(),
  [...notify.getAllProviders().keys()],
  results.map((r) => [r.channel, r.success, r.error]),
  logs,
)
console.log(JSON.stringify(output))
