import { createLogger } from '@molecule/api-logger-axiom'
import { safeStringify, axiomIngestUrl, retryAfterMs } from '@molecule/api-analytics-axiom'
const levels = ['trace', 'debug', 'info', 'warn', 'error']
const rows = []
for (const mode of ['json', 'object'])
  for (const level of levels) {
    const calls = [],
      mirror = []
    const inner = Object.fromEntries(
      levels.map((name) => [name, (...args) => mirror.push([name, ...args])]),
    )
    const logger = createLogger({
      token: 'fixture',
      dataset: 'logs',
      env: '',
      inner,
      fieldsMode: mode,
      level,
      beforeSend: (doc) => {
        delete doc._time
        calls.push(doc)
        return null
      },
    })
    for (let i = 0; i < 60; i++) {
      const args = [
        ['msg', i, true, { x: 2 }],
        [],
        [false, i, ['a', 'b'], null],
        [
          { x: 'a', n: 1 },
          { p: 2, x: 'b' },
        ],
        ['ok', { 한국: '文', nested: { x: 1 } }],
        ['count', -3, 0],
      ][i % 6]
      logger[levels[i % 5]](...args)
    }
    await logger.shutdown()
    rows.push({ level, mode, calls, mirror })
  }
const cycle = { n: 123456789012345678901n }
cycle.self = cycle
const urls = ['abc', '🔥 +/#%', '!~*()', 'mix / @'].map((name) => [name, axiomIngestUrl(name)])
const retry = ['1', '3.5', ' 80 ', 'bad', '0.001'].map((x) => [x, retryAfterMs(x)])
process.stdout.write(JSON.stringify({ rows, cycle: safeStringify(cycle), urls, retry }))
