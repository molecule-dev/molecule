import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const { createLogger } = await import(pathToFileURL(process.argv[2]))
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
