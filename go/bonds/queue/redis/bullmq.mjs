import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { Queue, Worker } from 'bullmq'
import Redis from 'ioredis'

let producer, workers, brokerURL, prefix, stalledInterval
const queues = new Map()
const consumers = new Map()
const rejected = () => new Error('The Redis queue subscriber rejected the message.')

function client(url, options) {
  const connection = new Redis(url, { connectTimeout: 5000, commandTimeout: 5000, ...options })
  connection.on('error', () => {})
  return connection
}

async function initialize(config) {
  brokerURL = config.url
  producer = client(brokerURL, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
  })
  prefix = config.prefix
  stalledInterval = config.stalledInterval
  await producer.connect()
  await producer.ping()
}

function queueByName(name) {
  let entry = queues.get(name)
  if (!entry) {
    const queue = new Queue(name, { connection: producer, prefix })
    queue.on('error', () => {})
    entry = { queue, generation: randomUUID() }
    queues.set(name, entry)
  }
  return entry
}

function jobFor(message) {
  return {
    name: 'message',
    data: { __molecule_queue_envelope: 1, body: message.body, attributes: message.attributes },
    opts: {
      jobId: message.id,
      delay: message.delay,
      attempts: message.attempts,
      backoff: { type: 'exponential', delay: 1000 },
    },
  }
}

async function receive(name, visibility) {
  let consumer = consumers.get(name)
  if (!consumer) {
    workers ??= client(brokerURL, { maxRetriesPerRequest: null })
    consumer = new Worker(name, undefined, {
      connection: workers,
      prefix,
      autorun: false,
      stalledInterval,
      maxStalledCount: 2,
    })
    consumer.on('error', () => {})
    consumers.set(name, consumer)
    await consumer.startStalledCheckTimer()
  }
  const token = randomUUID()
  const job = await consumer.getNextJob(token, { block: false })
  if (!job) return {}
  if ((await job.extendLock(token, visibility)) !== 1) return { code: 'lease' }
  const envelope = job.data !== null && job.data?.__molecule_queue_envelope === 1
  return {
    delivery: {
      id: job.id,
      token,
      body: envelope ? (job.data.body ?? null) : (job.data ?? null),
      attributes: envelope ? job.data.attributes : undefined,
      count: Math.max(job.attemptsStarted ?? 0, job.attemptsMade + 1),
      sent: job.timestamp,
    },
  }
}

async function settle(queue, message) {
  const job = await queue.getJob(message.job)
  if (!job) return { code: 'lease' }
  try {
    if (message.op === 'ack') await job.moveToCompleted(null, message.token, false)
    else await job.moveToFailed(rejected(), message.token, false)
  } catch (error) {
    if (/Missing lock|Lock mismatch|not in the active state|Missing key/.test(error?.message))
      return { code: 'lease' }
    throw error
  }
  return {}
}

async function operate(message) {
  switch (message.op) {
    case 'init':
      await initialize(message.config)
      return {}
    case 'ping':
      await producer.ping()
      return {}
    case 'list':
      return { names: [...queues.keys()].sort() }
    case 'close': {
      const stopped = await Promise.allSettled(
        [...consumers.values()].map((worker) => worker.close(true)),
      )
      const closed = await Promise.allSettled(
        [...queues.values()].map(({ queue }) => queue.close()),
      )
      producer.disconnect()
      workers?.disconnect()
      if ([...stopped, ...closed].some((result) => result.status === 'rejected'))
        throw new Error('BullMQ shutdown failed')
      return {}
    }
    case 'open':
      return { generation: queueByName(message.queue).generation }
    case 'delete': {
      const { queue } = queueByName(message.queue)
      const consumer = consumers.get(message.queue)
      if (consumer) await consumer.close(true)
      consumers.delete(message.queue)
      await queue.obliterate({ force: true })
      await queue.close()
      queues.delete(message.queue)
      return {}
    }
  }
  const entry = queues.get(message.queue)
  if (!entry || entry.generation !== message.generation) return { code: 'closed' }
  const { queue } = entry
  switch (message.op) {
    case 'send': {
      const job = jobFor(message.message)
      return { ids: [(await queue.add(job.name, job.data, job.opts)).id] }
    }
    case 'batch':
      return { ids: (await queue.addBulk(message.messages.map(jobFor))).map((job) => job.id) }
    case 'receive':
      return receive(message.queue, message.visibility)
    case 'ack':
    case 'nack':
      return settle(queue, message)
    case 'size': {
      const counts = await queue.getJobCounts('waiting', 'active', 'delayed')
      return { count: counts.waiting + counts.active + counts.delayed }
    }
    case 'purge':
      await queue.drain()
      return {}
    default:
      throw new Error('Unknown BullMQ queue operation')
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
let operations = Promise.resolve()
const respond = (payload) => process.stdout.write(JSON.stringify(payload) + '\n')
input.on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    input.close()
    return
  }
  operations = operations.then(async () => {
    try {
      const { code, ...result } = await operate(message)
      respond({ id: message.id, ok: !code, code, result })
      if (message.op === 'close') input.close()
    } catch {
      respond({ id: message.id, ok: false })
    }
  })
})
