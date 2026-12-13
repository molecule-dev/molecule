import { getLogger, unbond } from '@molecule/api-bond'
import { logger, getLevel, setLevel, setLogger, resetLogger, hasLogger } from '@molecule/api-logger'
import { provider, consoleLogger } from '@molecule/api-logger-console'
import { createConsoleSink } from '@molecule/api-activity-console'
import assert from 'node:assert/strict'
const levels = ['trace', 'debug', 'info', 'warn', 'error']
const output = []
const forward = getLogger()
const sink = createConsoleSink()
const data = {
  type: 'email',
  status: 'sent',
  id: '1',
  timestamp: '2026-01-01',
  recipient: 'hidden',
  payload: { private: true },
}
const log = (kind) =>
  Object.fromEntries(
    levels.map((level) => [level, (...args) => output.push([kind, level, ...args])]),
  )
const original = globalThis.console
try {
  globalThis.console = { ...original, ...log('console') }
  process.env.LOG_LEVEL = 'DEBUG'
  output.push(getLevel(), hasLogger())
  process.env.LOG_LEVEL = 'warn'
  output.push(getLevel())
  assert.equal(provider, consoleLogger)
  for (const l of levels) {
    forward[l](1)
    provider[l](2)
    logger[l](3)
  }
  setLogger(log('custom'))
  output.push(hasLogger())
  for (const minimum of [...levels, 'silent']) {
    setLevel(minimum)
    for (const l of levels) {
      logger[l](minimum, 4)
      forward[l](minimum, 5)
    }
  }
  setLevel('info')
  await sink.record(data)
  setLogger({
    info() {
      throw new Error('test')
    },
  })
  await sink.record(data)
  resetLogger()
  output.push(hasLogger())
  logger.info('reset')
  forward.debug('bound')
  unbond('logger')
  forward.debug('unbound')
  // Unbound forward logger dynamic LOG_LEVEL checks: unset, invalid, silent, trace
  delete process.env.LOG_LEVEL
  for (const l of levels) forward[l]('unset')
  process.env.LOG_LEVEL = 'bogus-level'
  for (const l of levels) forward[l]('invalid')
  process.env.LOG_LEVEL = 'silent'
  for (const l of levels) forward[l]('silent')
  process.env.LOG_LEVEL = 'trace'
  for (const l of levels) forward[l]('dynamic-trace')
} finally {
  globalThis.console = original
}
console.log(JSON.stringify(output))
