import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const { createLogger } = await import(pathToFileURL(process.argv[2]).href)
const inherited = []
const overridden = []
const console = []
const silent = []
const destination = (records, level) => ({
  type: 'stream',
  level,
  options: {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        records.push(chunk.toString().trimEnd())
        callback()
      },
    }),
  },
})
const json = createLogger({
  level: 'warn',
  transports: [destination(inherited), destination(overridden, 'debug')],
})
const colored = createLogger({ format: 'console', transports: [destination(console)] })
const muted = createLogger({ level: 'silent', transports: [destination(silent, 'trace')] })
for (const level of ['trace', 'debug', 'info', 'warn', 'error']) {
  for (const logger of [json, colored, muted])
    logger[level](`rust-${level}`, { fixture: 'rust-stream' })
}
const compact = (records) =>
  records.map((line) => {
    const { timestamp, ...record } = JSON.parse(line)
    if (!Number.isFinite(Date.parse(timestamp))) throw new Error('Missing valid logger timestamp')
    return record
  })
if (process.argv[3] === 'clock') {
  process.stdout.write(console[0])
} else {
  process.stdout.write(
    JSON.stringify({
      inherited: compact(inherited),
      overridden: compact(overridden),
      console: console.map((line) => line.slice(9)),
      silent: silent.length,
    }),
  )
}
