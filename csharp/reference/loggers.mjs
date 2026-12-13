import { createLogger as pino } from '@molecule/api-logger-pino'
import { createLogger as winston } from '@molecule/api-logger-winston'
import { Writable } from 'node:stream'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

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

// Extended error-argument parity for BOTH Pino & Winston
const collectJson = async (kind) => {
  const out = []
  const stream = new Writable({
    write(chunk, _enc, next) {
      const event = JSON.parse(String(chunk))
      delete event.pid
      delete event.hostname
      delete event.time
      delete event.timestamp
      for (const obj of [event, event.err, event.error]) {
        if (obj?.stack) {
          assert.ok(typeof obj.stack === 'string' && obj.stack.length > 0)
          delete obj.stack
        }
      }
      out.push(event)
      next()
    },
  })
  const logger =
    kind === 'pino'
      ? pino({ destination: stream, name: 'ext', level: 'trace' })
      : winston({ level: 'trace', transports: [{ type: 'stream', options: { stream } }] })
  logger.error('failed', new Error('disk full'))
  logger.error(new Error('disk full'), 'retry %d', 3)
  logger.error('ctx-error', { error: new Error('db'), code: 500 })
  logger.error('ctx-err', { err: new Error('net'), code: 502 })
  await new Promise((resolve) => setImmediate(resolve))
  return out
}

const errorCases = {
  pino: await collectJson('pino'),
  winston: await collectJson('winston'),
}

// Winston console format parity
const consoleLines = []
const consoleStream = new Writable({
  write(chunk, _enc, next) {
    consoleLines.push(String(chunk).trimEnd())
    next()
  },
})
const consoleLogger = winston({
  level: 'trace',
  format: 'console',
  transports: [{ type: 'stream', options: { stream: consoleStream } }],
})
consoleLogger.info('plain')
consoleLogger.info('with-meta', { a: 1 })
consoleLogger.warn('careful')
consoleLogger.error('failed', new Error('disk full'))
await new Promise((resolve) => setImmediate(resolve))

// Winston invalid stream transport error message
let invalidStreamError = null
try {
  winston({ transports: [{ type: 'stream', options: {} }] })
} catch (e) {
  invalidStreamError = e.message
}

// Winston file transport writes JSON line
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'winston-file-'))
let fileEvent = null
try {
  const logFile = path.join(tmpDir, 'app.log')
  const fileLogger = winston({
    level: 'info',
    transports: [{ type: 'file', options: { filename: logFile } }],
  })
  fileLogger.info('file-entry', { ok: true })
  await new Promise((resolve) => setTimeout(resolve, 100))
  const parsed = JSON.parse(readFileSync(logFile, 'utf8').trim())
  delete parsed.timestamp
  fileEvent = parsed
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}

// Pino child logger behavior (via pino native child on destination stream)
const { default: rawPino } = await import('pino')
const childEvents = []
const childStream = new Writable({
  write(chunk, _enc, next) {
    const ev = JSON.parse(String(chunk))
    delete ev.pid
    delete ev.hostname
    delete ev.time
    childEvents.push(ev)
    next()
  },
})
const basePino = rawPino({ level: 'trace', name: 'svc' }, childStream)
const childPino = basePino.child({ requestId: 'req-1', userId: 'u-1' })
childPino.info({ action: 'login', userId: 'u-override' }, 'handled')
const grandChild = childPino.child({ tenantId: 't-9' })
grandChild.warn('nested')
await new Promise((resolve) => setImmediate(resolve))

console.log(
  JSON.stringify({
    cases,
    rows,
    extended: {
      errorCases,
      consoleLines,
      invalidStreamError,
      fileEvent,
      childEvents,
    },
  }),
)
