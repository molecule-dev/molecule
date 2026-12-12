import { createProvider, upstreamKey } from '@molecule/api-upstream-balancer-default'
const members = [
  { host: 'a', port: 80 },
  { host: 'b', port: 80 },
  { host: 'b', port: 81, draining: true },
  { host: '::1', port: 81 },
]
const results = []
for (const failureCooldownMs of [undefined, 0, -1, 3.8, 100]) {
  let now = 0
  const p = createProvider({ failureCooldownMs, now: () => now })
  const events = []
  function run(op, ...args) {
    let value
    try {
      value = op === 'upstreamKey' ? upstreamKey(...args) : p[op](...args)
    } catch (e) {
      value = e.message
    }
    events.push({ now, op, args, value: value ?? null })
  }
  const [a, b, c, d] = members
  for (const x of members) run('upstreamKey', x)
  function cycle(set = members) {
    for (const x of set) {
      run('isSuspect', x)
      run('isDraining', x)
      run('pick', 'app', set)
      run('pickRetry', 'app', x, set)
    }
    run('pick', 'api', set)
    run('pickRetry', 'api', a, set)
  }
  cycle([])
  cycle([a])
  cycle([a, a])
  cycle()
  run('noteFailure', a)
  run('markDraining', upstreamKey(b))
  cycle()
  run('noteFailure', d)
  cycle()
  cycle([a, b])
  run('noteSuccess', d)
  run('clearDraining', upstreamKey(b))
  for (now of [2, 3, 99, 100, 9999, 10000]) cycle()
  run('reset')
  cycle()
  results.push({ failureCooldownMs, events })
}
console.log(JSON.stringify(results))
