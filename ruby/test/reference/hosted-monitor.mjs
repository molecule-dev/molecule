import { createProvider } from '@molecule/api-uptime-molecule'
const spec = { url: 'https://example.org/', ignored: 1 }
const schedule = {
  ...spec,
  method: 'HEAD',
  intervalSeconds: 60,
  paused: false,
  id: 'demo',
  alertPush: true,
}
const success = {
  status: 'operational',
  checkedAt: '2026-01-01',
  monitor: { id: 'demo' },
  monitors: [{ id: 'demo' }],
}
const cases = []
async function check(method, args, status = 200, body = success, apiKey = 'sample') {
  const settings = { apiKey, servicesUrl: 'https://broker.invalid/api///' }
  const provider = createProvider(settings)
  const calls = []
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  globalThis.fetch = async (url, options) => {
    calls.push([url, options.method, options.headers, JSON.parse(options.body)])
    return new Response(text, { status })
  }
  let outcome
  try {
    outcome = { result: await provider[method](...args) }
  } catch (e) {
    outcome = { message: e.message, status: e.status, errorKey: e.errorKey }
  }
  cases.push({ args, settings, method, status, text, calls, outcome })
}
for (const input of [
  spec,
  {},
  null,
  { ...spec, method: 'PATCH' },
  { ...spec, timeoutMs: 100 },
  { ...spec, expectStatus: 204, timeoutMs: 5000, expectText: 'ready', degradedLatencyMs: 1000 },
])
  await check('probe', [input])
for (const intervalSeconds of [1, 60, 86400, 86401, 2.5])
  await check('scheduleMonitor', [{ ...schedule, intervalSeconds }])
for (const [method, args] of [
  ['probe', [spec]],
  ['scheduleMonitor', [schedule]],
  ['listMonitors', []],
  ['monitorHistory', ['demo']],
  ['removeMonitor', ['demo']],
]) {
  await check(method, args)
  await check(method, args, 200, {})
  await check(method, args, 200, success, '')
  for (const code of [401, 402, 404, 413, 429, 503])
    await check(method, args, code, { error: 'fixture', errorKey: 'test.key' })
  await check(method, args, 502, 'gateway')
}
for (const limit of [0, 1, 1.5, 500, 501]) await check('monitorHistory', ['demo', limit])
await check('monitorHistory', [''])
await check('removeMonitor', [''])
console.log(JSON.stringify({ uptime: cases }))
