import * as git from '@molecule/api-git-provider'
import * as target from '@molecule/api-deploy-target'
import * as auth from '@molecule/api-external-auth'
import * as email from '@molecule/api-emails'
import * as activity from '@molecule/api-activity'
import * as bond from '@molecule/api-bond'
import assert from 'node:assert/strict'
async function failure(fn) {
  try {
    await fn()
  } catch (e) {
    return e.message
  }
  throw Error('expected failure')
}
const out = {}
for (const [kind, api, register, get, required, has, list] of [
  [
    'git-provider',
    git,
    git.registerGitProvider,
    git.getGitProvider,
    git.requireGitProvider,
    git.hasGitProvider,
    git.listGitProviders,
  ],
  [
    'deploy-target',
    target,
    (p) => target.setProvider(p.id, p),
    target.getProvider,
    target.requireProvider,
    target.hasProvider,
    () => Object.fromEntries(target.listProviders()),
  ],
]) {
  const cases = []
  async function capture() {
    cases.push([get('beta') ?? null, has('beta'), list(), await failure(() => required('other'))])
  }
  await capture()
  for (const p of [
    { id: 'beta', v: 1 },
    { id: 'alpha', v: 2 },
    { id: 'beta', v: 3 },
  ]) {
    register(p)
    assert.equal(required(p.id), p)
    await capture()
  }
  if (api === git) {
    git.clearGitProviders()
    await capture()
  } else assert.equal(target.DEPLOY_TARGET_BOND_TYPE, kind)
  out[kind] = cases
}
for (const [type, invoke, set, get, has, op, inputs] of [
  [
    'external-auth',
    auth.verifyUserToken,
    auth.setProvider,
    auth.getProvider,
    auth.hasProvider,
    'verifyUserToken',
    ['ok', 'expired'],
  ],
  [
    'emails',
    email.sendMail,
    email.setTransport,
    email.getTransport,
    email.hasTransport,
    'sendMail',
    [{ subject: 'Test', to: ['a', 'b'], html: '<b>test</b>' }],
  ],
]) {
  assert(!has())
  const rows = [await failure(get), await failure(() => invoke(inputs[0]))]
  for (const id of [1, 2]) {
    const provider = { [op]: (input) => (input === 'expired' ? null : { id, input }) }
    set(provider)
    assert(has() && get() === provider)
    for (const input of inputs) rows.push(await invoke(input))
  }
  set({
    [op]() {
      throw Error('delivery failure')
    },
  })
  rows.push(await failure(() => invoke(inputs[0])))
  out[type] = rows
}
const records = []
const event = { id: 'a', type: 'sms' }
assert(!activity.hasSink() && activity.getSink() === null)
await activity.record(event)
const sink = { record: (e) => records.push(e) }
activity.setSink(sink)
assert(activity.hasSink() && activity.getSink() === sink)
await activity.record(event)
bond.bond('logger', {
  warn: (msg, { eventId, eventType, error }) =>
    records.push([msg, eventId, eventType, error.message]),
})
activity.setSink({
  record() {
    throw Error('offline')
  },
})
await activity.record(event)
out.activity = records
console.log(JSON.stringify(out))
