import { logger, setLevel, getLevel, hasLogger, resetLogger, setLogger } from '@molecule/api-logger'
process.env.LOG_LEVEL = 'WARN'
const initial = getLevel()
process.env.LOG_LEVEL = 'trace'
const cached = getLevel()
const levels = ['trace', 'debug', 'info', 'warn', 'error']
const calls = []
const flags = [hasLogger()]
for (const id of ['one', 'two']) {
  setLogger(
    Object.fromEntries(levels.map((op) => [op, (...args) => calls.push([id, op, ...args])])),
  )
  flags.push(hasLogger())
  for (const min of [...levels, 'silent']) {
    setLevel(min)
    for (const op of levels) logger[op](min, { test: true })
  }
}
resetLogger()
flags.push(hasLogger())
console.log(JSON.stringify({ initial, cached, calls, flags }))
