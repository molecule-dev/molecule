import * as api from '@molecule/api-upstream-balancer'
import * as bond from '@molecule/api-upstream-balancer-default'
const members = [
  { host: 'a', port: 2 },
  { host: 'a', port: 3 },
  { host: 'b', port: 4, draining: true },
  { host: 'c', port: 5 },
]
const out = [api.hasProvider(), bond.DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS, bond.provider.name]
try {
  api.getProvider()
} catch (e) {
  out.push(e.message)
}
for (const cooldown of [-1, 0, 9, 10, 10000]) {
  let time = 0
  const provider = bond.createProvider({ now: () => time, failureCooldownMs: cooldown })
  api.setProvider(provider)
  out.push(api.hasProvider(), api.getProvider() === provider)
  for (const retry of [false, true])
    try {
      retry ? api.pickRetryUpstream('a', members[0], []) : api.pickUpstream('a', [])
    } catch (e) {
      out.push(e.message)
    }
  for (let i = 0; i < 180; i++) {
    const m = members[(i * 3) % 4],
      key = bond.upstreamKey(m),
      host = 'pool' + (i % 3)
    switch (i % 7) {
      case 0:
        api.noteUpstreamFailure(m)
        break
      case 1:
        api.markUpstreamDraining(key)
        break
      case 2:
        api.noteUpstreamSuccess(m)
        break
      case 3:
        api.clearUpstreamDraining(key)
        break
      case 4:
        time += 9
        break
      case 5:
        time++
        break
      case 6:
        if (i % 5 === 0) api.resetUpstreamBalancerForTest()
    }
    const pool = i % 17 === 0 ? [m, m] : members.slice(0, 1 + (i % 4))
    out.push(
      key,
      api.upstreamSuspect(m),
      api.upstreamDraining(m),
      members.indexOf(api.pickUpstream(host, pool)),
      members.indexOf(api.pickRetryUpstream(host, m, pool)),
    )
  }
}
console.log(JSON.stringify(out))
