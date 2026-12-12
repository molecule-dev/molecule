import { createLogger as pino } from '@molecule/api-logger-pino'
import { createLogger as winston } from '@molecule/api-logger-winston'
import { Writable } from 'node:stream'
import assert from 'node:assert/strict'
import os from 'node:os'
const rows = [],
  levels = ['trace', 'debug', 'info', 'warn', 'error', 'silent']
const cases = [
  [],
  ['hello'],
  ['title', { count: 3, label: 'ok' }],
  [{ answer: 42 }, 'field %d', 3],
  [{ value: 'message' }],
  [7],
  [false],
  [null],
  ['hello', 'world', 4],
  ['%s %d %% %j', 'n', 13, { i: 1 }],
  ['abc', null],
  ['ok', { nested: { value: true } }],
  ['msg', true, 1],
  ['%s: %i', 'count', '2'],
  ['percent %%'],
  ['one', { err: new Error('timeout') }],
  [new Error('boom')],
]
for (const kind of ['pino', 'winston'])
  for (const level of levels)
    for (const override of kind === 'pino' ? [null] : [null, 'error', 'silent']) {
      const events = []
      const stream = new Writable({
        write(chunk, enc, next) {
          const event = JSON.parse(String(chunk))
          if (kind === 'pino') {
            assert.equal(event.pid, process.pid)
            assert.equal(event.hostname, os.hostname())
            assert.ok(Math.abs(Date.now() - event.time) < 10000)
            delete event.pid
            delete event.hostname
            delete event.time
          } else {
            assert.ok(Math.abs(Date.now() - Date.parse(event.timestamp)) < 10000)
            delete event.timestamp
          }
          for (const obj of [event, event.err])
            if (obj?.stack) {
              assert.match(obj.stack, /Error: (timeout|boom)/)
              delete obj.stack
            }
          events.push(event)
          next()
        },
      })
      const logger =
        kind === 'pino'
          ? pino({ destination: stream, name: 'test', level })
          : winston({
              level,
              transports: [{ type: 'stream', level: override ?? undefined, options: { stream } }],
            })
      for (const severity of levels.slice(0, 5)) for (const args of cases) logger[severity](...args)
      await new Promise((resolve) => setImmediate(resolve))
      rows.push({ kind, level, override, events })
    }
console.log(JSON.stringify({ cases, rows }))
