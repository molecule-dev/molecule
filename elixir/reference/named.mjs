import { bond, unbond } from '@molecule/api-bond'
import * as n from '@molecule/api-notifications'
import * as w from '@molecule/api-wearable'
import * as l from '@molecule/api-instance-leadership'
import * as e from '@molecule/api-emails-inbound'
import assert from 'node:assert/strict'
const error = async (f) => {
  try {
    await f()
  } catch (err) {
    return err.message
  }
  throw Error('missing failure')
}
const result = {}
const rows = []
for (const name of ['z', 'alpha', 'z', 'other']) {
  w.setProvider(name, { name, v: rows.length })
  rows.push([w.getProvider(name), w.hasProvider(name), w.listProviders()])
}
unbond('wearable', 'alpha')
result.wearable = [
  rows,
  w.getOptionalProvider('alpha'),
  w.hasProvider('alpha'),
  w.listProviders(),
  await error(() => w.getProvider('alpha')),
]
const logs = []
bond('logger', { warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) })
assert(!n.hasProvider())
assert.deepEqual(await n.notifyAll({}), [])
const sinks = {
  z: { send: async (m) => ({ success: true, echo: m, channel: 'overridden' }) },
  alpha: { send: async () => ({ success: false, error: 'queue full' }) },
  other: {
    send: async () => {
      throw Error('offline')
    },
  },
}
for (const [name, sink] of Object.entries(sinks)) {
  n.setProvider(name, sink)
  assert(n.getProvider(name) === sink && n.getAllProviders().get(name) === sink)
}
assert(n.hasProvider())
const sent = await n.notifyAll({ message: 'hello' })
assert.equal(new Set(sent.map((x) => x.sentAt)).size, 1)
result.notifications = [sent.map(({ sentAt, ...x }) => x), logs]
const lead = () => [l.hasProvider(), l.isLeader(), l.leadershipState()]
const before = lead()
await l.releaseLeadership()
const missing = await error(l.getProvider)
let active = false
const provider = {
  isLeader: () => active,
  state: () => (active ? 'leader' : 'follower'),
  acquire: (opts) => {
    active = opts.ready
  },
  release: () => {
    active = false
  },
}
l.setProvider(provider)
assert(l.getProvider() === provider)
l.acquireLeadership({ ready: true })
const after = lead()
await l.releaseLeadership()
result.leader = [before, missing, after, lead()]
const email = [await error(e.getProvider)]
for (const mode of ['absent', 'off', 'on']) {
  const handler = {
    parseWebhookPayload: (headers, body) => ({ headers, body }),
    verifySignature: (headers, body) => headers.signature === body,
    supportsReply: () => mode === 'on',
  }
  if (mode !== 'absent') handler.replyTo = (mail, reply) => ({ mail, reply })
  e.setProvider(handler)
  assert(e.hasProvider() && e.getProvider() === handler)
  const headers = { signature: 'value' }
  const mail = await e.parseWebhookPayload(headers, 'value')
  const send = () => e.replyTo(mail, { body: 'OK' })
  email.push([
    mail,
    await e.verifySignature(headers, 'value'),
    await e.verifySignature(headers, 'bad'),
    e.supportsReply(),
    mode === 'on' ? await send() : await error(send),
  ])
}
result.email = email
console.log(JSON.stringify(result))
