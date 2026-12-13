import { createProvider as cloud } from '@molecule/api-scheduler-cloudflare'
import { createProvider as local } from '@molecule/api-scheduler-default'
const Native = Date
const start = 1700000000000
let now = start
globalThis.Date = class extends Native {
  constructor(...a) {
    super(...(a.length ? a : [now]))
  }
  static now() {
    return now
  }
}
Object.defineProperty(globalThis, 'performance', { value: { now: () => now } })
const timers = new Set()
function timer(fn, delay, period = 0) {
  const item = { fn, due: now + delay, period, unref() {} }
  timers.add(item)
  return item
}
globalThis.setInterval = (fn, d) => timer(fn, d, d)
globalThis.setTimeout = (fn, d) => timer(fn, d)
globalThis.clearTimeout = globalThis.clearInterval = (t) => timers.delete(t)
async function advance(ms) {
  const end = now + ms
  while (true) {
    const next = [...timers].filter((t) => t.due <= end).sort((a, b) => a.due - b.due)[0]
    if (!next) break
    now = next.due
    if (next.period) next.due += next.period
    else timers.delete(next)
    next.fn()
    await Promise.resolve()
  }
  now = end
}
const rows = []
for (const kind of ['local', 'cloud', 'respect']) {
  now = start
  const scheduler =
    kind === 'local'
      ? local({ staggerMs: 5 })
      : cloud({ respectIntervalWithinIsolate: kind === 'respect' })
  const calls = [],
    states = []
  const snap = () =>
    states.push({
      all: scheduler.getAllStatuses(),
      one: scheduler.getStatus('alpha'),
      unknown: scheduler.getStatus('absent'),
      calls: calls.slice(),
    })
  const add = (name, intervalMs, enabled = true) =>
    scheduler.schedule({
      name,
      enabled,
      intervalMs,
      handler: async () => {
        calls.push(name)
        if (name === 'beta' && calls.filter((x) => x === 'beta').length % 2 === 1)
          throw Error('fixture')
      },
    })
  const tick = async (n) => {
    await advance(n)
    if (kind !== 'local') await scheduler.runDueTasks()
    snap()
  }
  add('alpha', 20)
  add('off', 12, false)
  add('beta', 30)
  snap()
  if (kind !== 'local') await scheduler.runDueTasks()
  scheduler.start()
  scheduler.start()
  snap()
  for (const n of [0, 5, 15, 15, 5, 20, 5]) await tick(n)
  add('alpha', 20)
  snap()
  await tick(0)
  add('late', 10)
  snap()
  await tick(10)
  const removed = [
    scheduler.unschedule('alpha'),
    scheduler.unschedule('alpha'),
    scheduler.unschedule('none'),
  ]
  await tick(10)
  scheduler.stop()
  snap()
  await tick(50)
  scheduler.start()
  snap()
  await tick(0)
  await tick(5)
  scheduler.stop()
  snap()
  rows.push({ kind, states, removed })
}
console.log(JSON.stringify(rows))
