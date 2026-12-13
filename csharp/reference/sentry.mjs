import { registerHooks } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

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
const { provider: p, sentrySecretDefinitions } = await import('@molecule/api-error-tracking-sentry')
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

// Clearing SENTRY_DSN after initialization returns to no-op mode
delete process.env.SENTRY_DSN
const afterClear = [
  p.captureMessage('noop-after-clear') ?? null,
  p.captureException(new Error('noop')) ?? null,
]

// Fresh process: SENTRY_ENVIRONMENT fallback to NODE_ENV + invalid SENTRY_TRACES_SAMPLE_RATE warning
const refDir = path.dirname(fileURLToPath(import.meta.url))
const fallbackProbe = JSON.parse(
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import { registerHooks } from 'node:module'
import { bond } from '@molecule/api-bond'
const initCalls = []
const warns = []
globalThis.__initCalls = initCalls
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === '@sentry/node') {
      return {
        url: 'data:text/javascript,' + encodeURIComponent(
          'export const init=(o)=>{globalThis.__initCalls.push(o)};export const captureMessage=()=>"id1";export const captureException=()=>"id2";export const setUser=()=>{};export const flush=async()=>true;'
        ),
        shortCircuit: true,
      }
    }
    return next(spec, ctx)
  },
})
bond('logger', { trace(){}, debug(){}, info(){}, warn(...a){ warns.push(a.join(' ')) }, error(){} })
process.env.SENTRY_DSN = 'https://public@example.invalid/2'
process.env.SENTRY_ENVIRONMENT = ''
process.env.NODE_ENV = 'staging'
process.env.SENTRY_TRACES_SAMPLE_RATE = '1.5'
const { provider } = await import('@molecule/api-error-tracking-sentry')
provider.captureMessage('probe')
console.log(JSON.stringify({ init: initCalls[0], warns }))
`,
    ],
    { cwd: refDir, encoding: 'utf8' },
  ),
)

console.log(
  JSON.stringify({
    calls,
    disabled,
    contexts,
    user,
    afterClear,
    fallbackProbe,
    secrets: sentrySecretDefinitions,
  }),
)
