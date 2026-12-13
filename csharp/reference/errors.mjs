import { bond } from '@molecule/api-bond'
import * as p from '@molecule/api-error-tracking'
import { provider } from '@molecule/api-error-tracking-console'
import assert from 'node:assert/strict'
const trace = []
const ids = new Set()
bond(
  'logger',
  Object.fromEntries(
    ['trace', 'debug', 'info', 'warn', 'error'].map((level) => [
      level,
      (message, fields) => {
        const { eventId, ...rest } = fields
        if (eventId) {
          assert.match(eventId, /^[0-9a-f-]{36}$/)
          ids.add(eventId)
        }
        if (rest.error instanceof Error) rest.error = rest.error.message
        trace.push([level, message, rest])
      },
    ]),
  ),
)
trace.push(
  p.hasProvider(),
  p.getOptionalProvider(),
  p.captureMessage('x'),
  p.captureException('y'),
  await p.flush(),
)
try {
  p.getProvider()
} catch (e) {
  trace.push(e.message)
}
p.setProvider(provider)
trace.push(p.hasProvider(), p.getOptionalProvider() === provider, p.getProvider() === provider)
p.setUser({ id: 'default' })
for (const level of ['debug', 'warning', 'error', 'fatal', 'info', undefined])
  assert.ok(ids.has(p.captureMessage('test', level)))
assert.ok(
  ids.has(
    p.captureException('err', {
      tags: { key: 'v' },
      extra: { n: 2 },
      request: { url: '/' },
      user: { id: 'local' },
    }),
  ),
)
p.setUser(null)
assert.ok(ids.has(p.captureMessage('next')))
trace.push(ids.size, await p.flush(10))
p.setProvider(
  new Proxy(
    {},
    {
      get: () => () => {
        throw new Error('offline')
      },
    },
  ),
)
p.setUser(null)
trace.push(p.captureMessage('test'), p.captureException('x'), await p.flush())
const levels = []
for (const method of ['trace', 'debug', 'info', 'warn', 'error', 'log'])
  console[method] = (...args) => levels.push([method, ...args])
const l = await import('@molecule/api-logger-loglevel')
for (const level of Object.keys(l.levelMap)) {
  l.setLevel(level)
  levels.push(l.getLevel())
  for (const name of ['trace', 'debug', 'info', 'warn', 'error']) l.provider[name](name, 1)
}
const other = l.createLogger({ name: 'other', level: 'warn' })
other.info('no')
other.error('yes')
l.provider.error('silent')
l.createLogger({ name: 'other' })
other.info('again')
l.createLogger()
l.provider.warn('default')
process.stdout.write(JSON.stringify({ trace, levels }))
