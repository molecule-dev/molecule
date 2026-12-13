import { Writable } from 'node:stream'
import { createLogger as pino } from '@molecule/api-logger-pino'
import { createLogger as winston } from '@molecule/api-logger-winston'
import { createLogger as axiom } from '@molecule/api-logger-axiom'
const cases = []
const calls = [
  ['trace', 'traced'],
  ['debug', 'logged', 42],
  ['info', 'request %s %d', '/index', 200],
  ['warn', 'larger', { count: 3 }],
  ['error', 'missing', { id: 12, ok: false }],
  ['info', 'ok', true, 17],
  ['info', { source: 'test' }, 'done %s', 'now'],
  ['info', 'nested', { req: { id: 'q' }, values: [1, 3] }],
  ['warn', 'percent %% %s', 'value'],
  ['debug', 'extra', false],
  ['info', '%j', { id: 5 }, 'suffix'],
]
for (const kind of ['pino', 'winston', 'axiom']) {
  for (const level of ['trace', 'info', 'error', ...(kind === 'axiom' ? [] : ['silent'])]) {
    const rows = []
    const sink = new Writable({
      write(chunk, _, done) {
        const row = JSON.parse(chunk.toString())
        for (const k of ['timestamp', 'pid', 'hostname', 'time']) delete row[k]
        rows.push(row)
        done()
      },
    })
    const p =
      kind === 'pino'
        ? pino({ level, destination: sink, name: 'test' })
        : kind === 'winston'
          ? winston({ level, transports: [{ type: 'stream', options: { stream: sink } }] })
          : axiom({
              inner: null,
              token: 'fixture',
              dataset: 'test',
              level,
              service: 'test',
              env: 'spec',
              beforeSend(row) {
                delete row._time
                rows.push(row)
                return null
              },
            })
    for (const [method, ...args] of calls) p[method](...args)
    if (kind === 'axiom') await p.shutdown()
    await new Promise((resolve) => setImmediate(resolve))
    cases.push({ kind, level, rows })
  }
}
console.log(JSON.stringify({ calls, cases }))
