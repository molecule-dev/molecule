import { createHash } from 'node:crypto'
import http from 'node:http'
import { Writable } from 'node:stream'

import { bond } from '@molecule/api-bond'
import * as pinoPkg from '@molecule/api-logger-pino'
import * as winstonPkg from '@molecule/api-logger-winston'
import * as sqsPkg from '@molecule/api-queue-sqs'

const noop = () => {}
bond('logger', { trace: noop, debug: noop, info: noop, warn: noop, error: noop })

const out = {}

// 11. @molecule/api-logger-pino
{
  const records = []
  const dest = {
    write(chunk) {
      records.push(JSON.parse(chunk))
    },
  }
  const log = pinoPkg.createLogger({ name: 'orders', level: 'debug', destination: dest })
  const err = new Error('db timeout')
  log.trace('dropped')
  log.debug('booting')
  log.info('listening on', 8080)
  log.info('request', { method: 'GET', status: 200 })
  log.warn({ reqId: 'r-1' }, 'slow query', 250)
  log.error('query failed', err)
  log.error('wrapped failure', { error: err, code: 500 })
  log.error(err)
  log.info()

  const silentRecords = []
  const silent = pinoPkg.createLogger({
    level: 'silent',
    destination: {
      write(chunk) {
        silentRecords.push(chunk)
      },
    },
  })
  silent.error('never')

  const passRecords = []
  const pass = pinoPkg.createLogger({
    destination: {
      write(chunk) {
        passRecords.push(JSON.parse(chunk))
      },
    },
  })
  pass.trace('all-through')

  const normalizePino = (r) => {
    const { time, pid, hostname, err: e, error: e2, ...rest } = r
    return {
      ...rest,
      hasMeta: typeof time === 'number' && typeof pid === 'number' && typeof hostname === 'string',
      ...(e
        ? {
            err: {
              message: e.message,
              hasStack: typeof e.stack === 'string' && e.stack.includes('db timeout'),
            },
          }
        : {}),
      ...(e2
        ? {
            error: {
              message: e2.message,
              hasStack: typeof e2.stack === 'string' && e2.stack.includes('db timeout'),
            },
          }
        : {}),
    }
  }

  out.loggerPino = {
    records: records.map(normalizePino),
    silentCount: silentRecords.length,
    passThroughLevels: passRecords.map((r) => [r.level, r.msg]),
  }
}

// 12. @molecule/api-logger-winston
{
  const allLines = []
  const errLines = []
  const makeStream = (bucket) =>
    new Writable({
      write(chunk, _enc, cb) {
        bucket.push(JSON.parse(chunk.toString()))
        cb()
      },
    })
  const log = winstonPkg.createLogger({
    level: 'debug',
    format: 'json',
    transports: [
      { type: 'stream', options: { stream: makeStream(allLines) } },
      { type: 'stream', level: 'error', options: { stream: makeStream(errLines) } },
      { type: 'stream', level: 'silent', options: { stream: makeStream([]) } },
    ],
  })
  const err = new Error('disk full')
  log.trace('dropped')
  log.debug('booting')
  log.info('port', 3000)
  log.info('request', { method: 'POST', ok: true })
  log.warn('warn', { code: 429 })
  log.error('write failed', err)
  log.error('wrapped', { error: err })
  log.error(err)
  log.info()

  const silentBucket = []
  const silentLog = winstonPkg.createLogger({
    level: 'silent',
    format: 'json',
    transports: [{ type: 'stream', options: { stream: makeStream(silentBucket) } }],
  })
  silentLog.error('suppressed')

  const traceBucket = []
  const traceLog = winstonPkg.createLogger({
    format: 'json',
    transports: [{ type: 'stream', options: { stream: makeStream(traceBucket) } }],
  })
  traceLog.trace('traced')

  const consoleLines = []
  const consoleStream = new Writable({
    write(chunk, _enc, cb) {
      consoleLines.push(chunk.toString())
      cb()
    },
  })
  const consoleLog = winstonPkg.createLogger({
    format: 'console',
    transports: [{ type: 'stream', options: { stream: consoleStream } }],
  })
  consoleLog.info('hello console', { a: 1 })

  let badStreamErr = null
  try {
    winstonPkg.createLogger({ transports: [{ type: 'stream', options: {} }] })
  } catch (e) {
    badStreamErr = e.message
  }

  const normalizeWin = (r) => {
    const { timestamp, stack, error: e2, ...rest } = r
    return {
      ...rest,
      hasTs: typeof timestamp === 'string',
      hasStack: typeof stack === 'string' && stack.includes('disk full'),
      ...(e2
        ? {
            error: {
              message: e2.message,
              hasStack: typeof e2.stack === 'string' && e2.stack.includes('disk full'),
            },
          }
        : {}),
    }
  }

  out.loggerWinston = {
    allLines: allLines.map(normalizeWin),
    errLines: errLines.map(normalizeWin),
    silentCount: silentBucket.length,
    traceLevels: traceBucket.map((r) => [r.level, r.message]),
    consoleMatches: /^\d{2}:\d{2}:\d{2} .*info.*: hello console \{"a":1\}/.test(consoleLines[0]),
    badStreamErr,
  }
}

// 13. @molecule/api-queue-sqs
{
  const calls = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const target = String(req.headers['x-amz-target'] ?? '').replace('AmazonSQS.', '')
      const body = raw ? JSON.parse(raw) : {}
      const signed = String(req.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256 ')
      calls.push({ target, body, signed })

      const reply = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/x-amz-json-1.0' })
        res.end(JSON.stringify(payload))
      }

      if (target === 'GetQueueUrl') {
        if (body.QueueName === 'missing-strict' || body.QueueName === 'missing-auto') {
          if (
            body.QueueName === 'missing-auto' &&
            calls.some((c) => c.target === 'CreateQueue' && c.body.QueueName === 'missing-auto')
          ) {
            return reply(200, { QueueUrl: 'http://sqs.local/000/missing-auto' })
          }
          return reply(400, {
            __type: 'com.amazonaws.sqs#QueueDoesNotExist',
            message: 'The specified queue does not exist.',
          })
        }
        return reply(200, { QueueUrl: `http://sqs.local/000/${body.QueueName}` })
      }
      if (target === 'GetQueueAttributes') {
        if (body.AttributeNames?.includes('QueueArn')) {
          return reply(200, { Attributes: { QueueArn: 'arn:aws:sqs:us-east-1:000:dead-q' } })
        }
        return reply(200, { Attributes: { ApproximateNumberOfMessages: '7' } })
      }
      if (target === 'CreateQueue') {
        return reply(200, { QueueUrl: `http://sqs.local/000/${body.QueueName}` })
      }
      if (target === 'ListQueues') {
        return reply(200, {
          QueueUrls: ['http://sqs.local/000/jobs', 'http://sqs.local/000/events.fifo'],
        })
      }
      const md5 = (text) => createHash('md5').update(text, 'utf8').digest('hex')
      if (target === 'SendMessage') {
        return reply(200, {
          MessageId: `srv-${calls.length}`,
          MD5OfMessageBody: md5(body.MessageBody),
        })
      }
      if (target === 'SendMessageBatch') {
        return reply(200, {
          Successful: body.Entries.map((e) => ({
            Id: e.Id,
            MessageId: `batch-${e.Id}`,
            MD5OfMessageBody: md5(e.MessageBody),
          })),
        })
      }
      if (target === 'ReceiveMessage') {
        const jsonBody = JSON.stringify({ ok: true })
        return reply(200, {
          Messages: [
            {
              MessageId: 'm-json',
              ReceiptHandle: 'rh-1',
              Body: jsonBody,
              MD5OfBody: md5(jsonBody),
              MessageAttributes: { priority: { DataType: 'Number', StringValue: '5' } },
              Attributes: { ApproximateReceiveCount: '2', SentTimestamp: '1700000000000' },
            },
            {
              MessageId: 'm-raw',
              ReceiptHandle: 'rh-2',
              Body: 'plain text',
              MD5OfBody: md5('plain text'),
              Attributes: { ApproximateReceiveCount: '1' },
            },
          ],
        })
      }
      return reply(200, {})
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const endpoint = `http://127.0.0.1:${port}`

  try {
    const provider = sqsPkg.createProvider({
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      endpoint,
    })

    const stdQueue = await provider.createQueue('jobs', {
      visibilityTimeout: 45.9,
      messageRetentionSeconds: 86400,
      maxMessageSize: 65536,
      deadLetterQueue: { name: 'dead-q', maxReceiveCount: 4 },
    })
    const fifoQueue = await provider.createQueue('events', { fifo: true })
    const queueList = await provider.listQueues()

    const stdId = await stdQueue.send({
      id: 'id-1',
      body: { task: 'email' },
      attributes: { attempts: 3, kind: 'welcome' },
      delaySeconds: 15,
    })
    const fifoId = await fifoQueue.send({
      id: 'fifo-1',
      body: { seq: 1 },
      groupId: 'grp-a',
    })
    const batchMsgs = Array.from({ length: 12 }, (_, i) => ({ id: `b-${i}`, body: { i } }))
    const batchIds = await stdQueue.sendBatch(batchMsgs)

    const emptyRecv = await stdQueue.receive({ maxMessages: 0 })
    const received = await stdQueue.receive({
      maxMessages: 25,
      visibilityTimeout: 60,
      waitTimeSeconds: 5,
    })
    await received[0].ack()
    await received[0].ack()
    await received[0].nack()
    await received[1].nack()
    await received[1].ack()

    const queueSize = await stdQueue.size()
    await stdQueue.purge()
    await provider.deleteQueue('jobs')

    let strictErrName = null
    try {
      await provider.queue('missing-strict').send({ body: 1 })
    } catch (e) {
      strictErrName = e.name
    }

    const autoProvider = sqsPkg.createProvider({
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      endpoint,
      autoCreateQueues: true,
    })
    const autoId = await autoProvider.queue('missing-auto').send({ id: 'a-1', body: { hi: 1 } })

    await provider.close()
    await autoProvider.close()

    out.queueSqs = {
      calls,
      queueList,
      stdId,
      fifoId,
      batchIds,
      emptyRecv,
      received: received.map((m) => ({
        id: m.id,
        body: m.body,
        receiptHandle: m.receiptHandle,
        attributes: m.attributes ?? null,
        receiveCount: m.receiveCount,
        sentTimestamp: m.sentTimestamp ? m.sentTimestamp.toISOString() : null,
      })),
      queueSize,
      strictErrName,
      autoId,
    }
  } finally {
    server.close()
  }
}

console.log(JSON.stringify(out))
