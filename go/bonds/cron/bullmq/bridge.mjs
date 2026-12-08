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
const pauseKey = (name) => `${prefix}:${queueName}:cron-paused:${name}`

async function init(config) {
  if (queue) throw new Error('already configured')
  queueName = config.queue
  prefix = config.prefix
  connection = new Redis(config.redis, { maxRetriesPerRequest: null, connectTimeout: 5000 })
  connection.on('error', () => {})
  await connection.ping()
  queue = new Queue(queueName, { connection, prefix })
  queue.on('error', () => {})
  worker = new Worker(
    queueName,
    async (job) => {
      if (!registered.has(job.name) || (await connection.exists(pauseKey(job.name)))) return
      const id = String(++nextTick)
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          running.delete(id)
          reject(new Error('cron handler did not complete before its deadline'))
        }, config.handlerTimeout)
        running.set(id, (ok) => {
          clearTimeout(timer)
          if (ok) resolve()
          else reject(new Error('cron handler failed'))
        })
        send({ tick: id, name: job.name })
      })
    },
    { connection, prefix, concurrency: config.concurrency },
  )
  worker.on('error', () => {})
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
        return { paused: Boolean(await connection.exists(pauseKey(message.name))) }
      } catch (error) {
        if (!prior) registered.delete(message.name)
        throw error
      }
    }
    case 'cancel': {
      const removed = await queue.removeJobScheduler(message.name)
      await connection.del(pauseKey(message.name))
      registered.delete(message.name)
      return { removed }
    }
    case 'pause':
      await connection.set(pauseKey(message.name), '1')
      return {}
    case 'resume':
      await connection.del(pauseKey(message.name))
      return {}
    case 'close':
      for (const resolve of running.values()) resolve(false)
      running.clear()
      await worker.close(true)
      await queue.close()
      connection.disconnect()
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
