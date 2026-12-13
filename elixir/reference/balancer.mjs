import * as p from '@molecule/api-upstream-balancer'
import {
  createProvider,
  upstreamKey,
  DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS,
} from '@molecule/api-upstream-balancer-default'
let now = 1000
const provider = createProvider({ now: () => now, failureCooldownMs: 20.9 })
p.setProvider(provider)
const a = { host: 'a', port: 80 },
  b = { host: 'b', port: 80 },
  c = { host: 'c', port: 90, draining: true },
  members = [a, b, c]
const ops = []
function run(op, ...args) {
  let result
  try {
    result = p[op](...args) ?? null
  } catch (e) {
    result = e.message
  }
  ops.push([op, args, result])
}
for (const host of ['one', 'one', 'two', 'one']) run('pickUpstream', host, members)
run('pickUpstream', 'one', [])
run('pickRetryUpstream', 'one', a, [])
run('pickRetryUpstream', 'one', a, [a, a])
run('pickRetryUpstream', 'one', a, [a])
run('noteUpstreamFailure', b)
run('upstreamSuspect', b)
run('markUpstreamDraining', upstreamKey(a))
run('upstreamDraining', c)
run('upstreamDraining', a)
run('pickRetryUpstream', 'two', a, members)
for (let i = 0; i < 5; i++) run('pickUpstream', 'one', members)
for (const step of [19, 1]) {
  now += step
  ops.push(['advance', [step], null])
  run('upstreamSuspect', b)
  run('pickUpstream', 'one', members)
}
run('clearUpstreamDraining', upstreamKey(a))
run('noteUpstreamFailure', b)
run('noteUpstreamSuccess', b)
run('upstreamSuspect', b)
run('upstreamDraining', a)
run('resetUpstreamBalancerForTest')
run('pickUpstream', 'one', members)
console.log(
  JSON.stringify({
    ops,
    name: provider.name,
    default: DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS,
    key: upstreamKey(a),
  }),
)
