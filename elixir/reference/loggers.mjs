import { Writable } from 'node:stream'
import { createLogger as pino } from '@molecule/api-logger-pino'
import { createLogger as winston } from '@molecule/api-logger-winston'
const rows = []
const levels = ['trace', 'debug', 'info', 'warn', 'error']
const args = [
  [],
  ['hello'],
  ['status', { count: 3, ready: true }],
  [{ count: 4 }, 'hello %s', 'there'],
  ['n = %d', 3],
  ['a', 'b', true, 1],
  [{ a: 'ok' }],
  ['%j', [1, 2], true],
  ['%s %i %f', 'hi', '13', '4.5'],
]
for (const kind of ['pino', 'winston'])
  for (const level of [...levels, 'silent']) {
    const events = []
    const stream = new Writable({
      write(chunk, enc, next) {
        const { time, hostname, pid, timestamp, ...rest } = JSON.parse(String(chunk))
        events.push(rest)
        next()
      },
    })
    const instance =
      kind === 'pino'
        ? pino({ destination: stream, name: 'test', level })
        : winston({ level, transports: [{ type: 'stream', options: { stream } }] })
    for (const k of levels) for (const values of args) instance[k](...values)
    await new Promise((resolve) => setImmediate(resolve))
    rows.push({ kind, level, events })
  }
console.log(JSON.stringify({ args, levels, rows }))
