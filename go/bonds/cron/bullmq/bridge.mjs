import { createInterface } from 'node:readline'
import { Queue, Worker } from 'bullmq'
import Redis from 'ioredis'

console.log = (...args) => console.error(...args)
console.info = console.log

let queue, worker, connection, queueName, prefix
let nextTick = 0
const running = new Map()
const registered = new Set()
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
const reportConnectionError = (source) => {
  let lastReport = -Infinity
  return () => {
    const now = Date.now()
    if (now - lastReport < 2_000) return
    lastReport = now
    send({ code: source })
  }
}
const pauseKeys = (name) => {
  const oldKey = `${prefix}:${queueName}:cron-paused:${name}`
  return prefix === 'bull' ? [`${queueName}:cron-paused:${name}`, oldKey] : [oldKey]
}
const paused = async (name) => Boolean(await connection.exists(...pauseKeys(name)))

async function init(config) {
  if (queue) throw new Error('already configured')
  queueName = config.queue
  prefix = config.prefix
  const connectionError = (source) =>
    config.reportConnectionErrors ? reportConnectionError(source) : () => {}
  const redisOptions = { maxRetriesPerRequest: null, connectTimeout: 5000 }
  if (config.tls) redisOptions.tls = { ...config.tls, rejectUnauthorized: true }
  connection = new Redis(config.redis, redisOptions)
  connection.on('error', connectionError('redis_connection'))
  await connection.ping()
  queue = new Queue(queueName, { connection, prefix })
  queue.on('error', connectionError('redis_queue'))
  worker = new Worker(
    queueName,
    async (job) => {
      if (!registered.has(job.name) || (await paused(job.name))) return
      const id = String(++nextTick)
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          running.delete(id)
          reject(new Error('cron handler did not complete before its deadline'))
        }, config.handlerTimeout)
        running.set(id, (ok) => {
          clearTimeout(timer)
          if (ok) resolve()
          else reject(new Error('The scheduled cron handler failed.'))
        })
        send({ tick: id, name: job.name })
      })
    },
    { connection, prefix, concurrency: config.concurrency },
  )
  worker.on('error', connectionError('redis_worker'))
  await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()])
}

async function operate(message) {
  if (message.op === 'init') return init(message.config)
  if (!queue) throw new Error('not configured')
  switch (message.op) {
    case 'schedule': {
      const prior = registered.has(message.name)
      registered.add(message.name)
      try {
        await queue.upsertJobScheduler(message.name, message.repeat, {
          name: message.name,
          data: {},
          opts: { removeOnComplete: 100, removeOnFail: 100 },
        })
        return { paused: await paused(message.name) }
      } catch (error) {
        if (!prior) registered.delete(message.name)
        throw error
      }
    }
    case 'cancel': {
      const removed = await queue.removeJobScheduler(message.name)
      if (!removed && !registered.has(message.name)) return { removed }
      await connection.del(...pauseKeys(message.name))
      registered.delete(message.name)
      return { removed }
    }
    case 'pause':
      await connection.set(pauseKeys(message.name)[0], '1')
      return {}
    case 'resume':
      await connection.del(...pauseKeys(message.name))
      return {}
    case 'list':
      return {
        jobs: await Promise.all(
          message.names.map(async (name) => {
            const [isPaused, scheduler] = await Promise.all([
              paused(name),
              queue.getJobScheduler(name),
            ])
            return { paused: isPaused, next: isPaused ? 0 : (scheduler?.next ?? 0) }
          }),
        ),
      }
    case 'close':
      try {
        await worker.close()
      } finally {
        try {
          await queue.close()
        } finally {
          connection.disconnect()
        }
      }
      return {}
    default:
      throw new Error('unknown operation')
  }
}

let operations = Promise.resolve()
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', (line) => {
  try {
    const request = JSON.parse(line)
    if (request.ack) {
      const finish = running.get(request.ack)
      running.delete(request.ack)
      if (finish) finish(request.ok)
      return
    }
    operations = operations.then(async () => {
      try {
        const result = await operate(request)
        send({ id: request.id, ok: true, result })
        if (request.op === 'close') input.close()
      } catch {
        send({ id: request.id, ok: false })
      }
    })
  } catch {
    input.close()
  }
})
