import * as p from '@molecule/api-upstream-balancer'
import {
  createProvider,
  upstreamKey,
  DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS,
} from '@molecule/api-upstream-balancer-default'
const members = [0, 1, 2, 3, 4].map((i) => ({
  host: 'host' + (i % 2),
  port: 100 + i,
  draining: i === 4,
}))
const result = [p.hasProvider()]
try {
  p.getProvider()
} catch (e) {
  result.push(e.message)
}
let now = 0
for (const failureCooldownMs of [undefined, 0, -1, 7.8]) {
  const provider = createProvider({ failureCooldownMs, now: () => now })
  p.setProvider(provider)
  result.push(
    p.hasProvider(),
    p.getProvider() === provider,
    provider.name,
    DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS,
  )
  for (const call of [
    () => p.pickUpstream('a', []),
    () => p.pickRetryUpstream('a', members[0], []),
  ]) {
    try {
      call()
    } catch (e) {
      result.push(e.message)
    }
  }
  for (let i = 0; i < 420; i++) {
    now += i % 5
    const a = members[(i * 3) % 5]
    const set = members.slice(0, 1 + (i % 5))
    if (i % 7 === 0) p.noteUpstreamFailure(a)
    if (i % 9 === 0) p.noteUpstreamSuccess(a)
    if (i % 11 === 0) p.markUpstreamDraining(upstreamKey(a))
    if (i % 17 === 0) p.clearUpstreamDraining(upstreamKey(a))
    if (i % 59 === 0) p.resetUpstreamBalancerForTest()
    const host = 'app' + (i % 3)
    result.push([
      upstreamKey(a),
      p.upstreamSuspect(a),
      p.upstreamDraining(a),
      members.indexOf(p.pickUpstream(host, set)),
      members.indexOf(p.pickRetryUpstream(host, a, set)),
    ])
  }
}
console.log(JSON.stringify(result))
