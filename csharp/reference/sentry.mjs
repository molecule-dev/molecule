import { registerHooks } from 'node:module'
const calls = []
globalThis.sentryCalls = calls
const mock = `
const record=name=>(...args)=>{globalThis.sentryCalls.push([name,...args]);return name==='flush'?true:'captured'}
export const init=record('init'),captureMessage=record('message'),captureException=record('exception'),flush=record('flush'),setUser=record('user')
`
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === '@sentry/node')
      return { url: 'data:text/javascript,' + encodeURIComponent(mock), shortCircuit: true }
    return next(spec, ctx)
  },
})
delete process.env.SENTRY_DSN
process.env.SENTRY_ENVIRONMENT = 'unit'
process.env.SENTRY_TRACES_SAMPLE_RATE = '.125'
const { provider: p } = await import('@molecule/api-error-tracking-sentry')
const disabled = [
  p.captureMessage('ignored'),
  p.captureException('ignored'),
  p.setUser({ id: 'ignored' }),
  await p.flush(12),
]
process.env.SENTRY_DSN = 'https://public@example.invalid/1'
const user = {
  id: 'id',
  email: 'a@example.invalid',
  ipAddress: '192.0.2.1',
  username: 'alice',
  omit: 'omitted',
}
p.setUser(user)
p.setUser(null)
const contexts = [
  undefined,
  {},
  { user },
  { tags: { string: 'ok', count: 3, flag: true } },
  { extra: { a: 42 } },
  { request: { path: '/test' } },
  {
    tags: { a: 'x' },
    user,
    extra: { request: 'old', nested: { x: 1 } },
    request: { method: 'GET' },
  },
]
for (const context of contexts) {
  for (const level of [undefined, 'info', 'debug', 'warning', 'error', 'fatal'])
    p.captureMessage('hello', level, context)
  p.captureException('boom', context)
}
await p.flush(5000)
console.log(JSON.stringify({ calls, disabled, contexts, user }))
