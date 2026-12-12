import { createProvider, MONITOR_LIMITS } from '@molecule/api-uptime-molecule'
const provider = createProvider({
  apiKey: 'fixture',
  servicesUrl: 'https://example.test/services/',
})
const url = 'https://example.test/path'
const rows = []
for (const [op, args, status = 200, body = {}] of [
  ['probe', [{ url }], 200, { status: 'operational', checkedAt: 'now' }],
  ['probe', [{}]],
  ['probe', [{ url }]],
  ['scheduleMonitor', [{ url, intervalSeconds: 59 }]],
  ['scheduleMonitor', [{ url, intervalSeconds: 60 }]],
  [
    'scheduleMonitor',
    [{ url, intervalSeconds: 86400, id: 'm', paused: false, alertPush: true, extra: 1 }],
    200,
    { monitor: { id: 'm' } },
  ],
  ['listMonitors', []],
  ['listMonitors', [], 200, { monitors: [{ id: 'm' }] }],
  ['monitorHistory', ['']],
  ['monitorHistory', ['m', 501]],
  ['monitorHistory', ['m'], 200, { checks: [] }],
  ['removeMonitor', ['']],
  ['removeMonitor', ['m'], 200, { removed: true, id: 'm' }],
  ...[401, 402, 404, 413, 429, 503].map((n) => [
    'probe',
    [{ url }],
    n,
    { error: 'limited', errorKey: 'e' },
  ]),
]) {
  const row = { op, args, status, body }
  globalThis.fetch = async (address, init) => {
    row.request = [address, init.method, init.headers.authorization, JSON.parse(init.body)]
    return new Response(JSON.stringify(body), { status })
  }
  try {
    row.value = await provider[op](...args)
  } catch (e) {
    row.error = [e.status, e.errorKey, e.message]
  }
  rows.push(row)
}
console.log(JSON.stringify({ limits: MONITOR_LIMITS, rows }))
