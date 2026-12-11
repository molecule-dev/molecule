import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createChildLogger, createLogger, provider } = await import(pathToFileURL(process.argv[2]))
if (process.argv[3] === 'pretty') {
  assert.equal(new Date().getTimezoneOffset(), -330)
  createLogger({ name: 'rust-pino', pretty: true }).warn('rust-pretty', {
    nested: { count: 2 },
    phase: 'rust-phase',
    hostname: 'rust-host',
    pid: 42,
  })
} else if (process.argv[3] === 'pretty-errors') {
  const logger = createLogger({ name: 'rust-pino', pretty: true })
  const error = new Error('rust-failure')
  error.stack = 'Error: rust-failure\n    at rust-fixture'
  logger.error('rust-error', { phase: 'rust-fixture', err: error })
  logger.error('rust-readable-error', { error })
} else if (process.argv[3] === 'transports') {
  const [all, errors, defaults, single] = process.argv.slice(4)
  const logger = createLogger({
    transport: {
      targets: [
        { target: 'pino/file', level: 'trace', options: { destination: all } },
        {
          target: 'pino/file',
          level: 'error',
          options: { destination: errors },
        },
        { target: 'pino/file', options: { destination: defaults } },
      ],
    },
  })
  logger.trace('rust-transport-trace')
  logger.debug('rust-transport-debug')
  logger.info('rust-transport-info')
  logger.error('rust-transport-error')
  createLogger({
    transport: { targets: [{ target: 'pino/file', options: { destination: single } }] },
  }).trace('rust-single-target-trace')
} else if (process.argv[3] === 'shared') {
  process.env.NODE_ENV = 'production'
  const child = createChildLogger({ request: 'rust-pino-request' })
  process.env.NODE_ENV = 'development'
  child.trace('rust-pino-child')
  provider.error('rust-pino-provider')
} else {
  compareJson()
}

function compareJson() {
  const records = []
  const destination = {
    write(line) {
      const { time, pid, hostname, ...record } = JSON.parse(line)
      assert.ok(Number.isInteger(time) && time > 0)
      assert.equal(pid, process.pid)
      assert.ok(hostname)
      records.push(record)
    },
  }

  const scoped = createLogger({
    name: 'rust-pino',
    level: 'warn',
    pretty: true,
    transport: { target: 'rust-unused-transport' },
    destination,
  })
  scoped.info('rust-suppressed')
  scoped.warn({ region: 'rust-region' }, 'rust-attempt %d', 7)
  scoped.error('rust-lookup', { phase: 'rust-fixture' })

  const passthrough = createLogger({ destination })
  passthrough.trace('rust-trace', { nested: { valid: true } })
  passthrough.debug('rust-debug')
  passthrough.info('rust-info')
  const error = new Error('rust-synthetic-error')
  error.stack = 'Error: rust-synthetic-error'
  passthrough.error('rust-error', { error })
  assert.equal(records.length, 6)
  process.stdout.write(JSON.stringify(records))
}
