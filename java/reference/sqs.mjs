import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { strict as assert } from 'node:assert'
for (const key of Object.keys(process.env))
  if (key.startsWith('AWS_') || key.toLowerCase().endsWith('_proxy')) delete process.env[key]
process.env.AWS_EC2_METADATA_DISABLED = 'true'
const { createProvider } = await import('@molecule/api-queue-sqs')
const requests = []
const md5 = (value) => createHash('md5').update(value).digest('hex')
function checksum(fields) {
  const hash = createHash('md5')
  const write = (s) => {
    const bytes = Buffer.from(s)
    const size = Buffer.alloc(4)
    size.writeInt32BE(bytes.length)
    hash.update(size)
    hash.update(bytes)
  }
  for (const k of Object.keys(fields).sort()) {
    write(k)
    write(fields[k].DataType)
    hash.update(Buffer.from([1]))
    write(fields[k].StringValue)
  }
  return hash.digest('hex')
}
function sent(m) {
  return {
    Id: m.Id,
    MessageId: 'm-' + (m.Id ?? 'one'),
    MD5OfMessageBody: md5(m.MessageBody),
    MD5OfMessageAttributes: m.MessageAttributes ? checksum(m.MessageAttributes) : undefined,
  }
}
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  const action = req.headers['x-amz-target'].split('.').pop()
  assert.ok(req.headers.authorization.startsWith('AWS4-HMAC-SHA256 Credential=fixture/'))
  assert.ok(req.headers.authorization.includes('/us-east-1/sqs/aws4_request'))
  requests.push({ action, body })
  let result = {}
  switch (action) {
    case 'GetQueueUrl':
    case 'CreateQueue':
      result = { QueueUrl: endpoint + '/123/' + body.QueueName }
      break
    case 'ListQueues':
      result = { QueueUrls: [endpoint + '/123/demo', endpoint + '/123/archive.fifo'] }
      break
    case 'GetQueueAttributes':
      result = {
        Attributes: {
          QueueArn: 'arn:aws:sqs:us-east-1:123:dead',
          ApproximateNumberOfMessages: '42',
        },
      }
      break
    case 'SendMessage':
      result = sent(body)
      break
    case 'SendMessageBatch':
      result = { Successful: body.Entries.map(sent) }
      break
    case 'ReceiveMessage':
      result = {
        Messages: ['{"a":1}', 'hello'].slice(0, body.MaxNumberOfMessages).map((text, i) => {
          const fields = { count: { DataType: 'Number', StringValue: '32' } }
          return {
            MessageId: 'message-' + i,
            Body: text,
            ReceiptHandle: 'receipt-' + i,
            MD5OfBody: md5(text),
            Attributes: { ApproximateReceiveCount: String(i + 1), SentTimestamp: '1810000000000' },
            MessageAttributes: fields,
            MD5OfMessageAttributes: checksum(fields),
          }
        }),
      }
      break
    case 'PurgeQueue':
    case 'DeleteMessage':
    case 'ChangeMessageVisibility':
    case 'DeleteQueue':
      break
    default:
      throw new Error('unexpected command')
  }
  res.writeHead(200, { 'content-type': 'application/x-amz-json-1.0' })
  res.end(JSON.stringify(result))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const endpoint = 'http://127.0.0.1:' + server.address().port
try {
  const provider = createProvider({
    region: 'us-east-1',
    accessKeyId: 'fixture',
    secretAccessKey: 'fixture',
    endpoint,
  })
  const names = await provider.listQueues()
  const cases = []
  for (const [name, opts] of [
    ['regular', null],
    [
      'created',
      {
        fifo: true,
        visibilityTimeout: 11.5,
        messageRetentionSeconds: 1234,
        maxMessageSize: 2048,
        deadLetterQueue: { name: 'dead', maxReceiveCount: 4 },
      },
    ],
    ['already.fifo', {}],
  ]) {
    const q = opts ? await provider.createQueue(name, opts) : provider.queue(name)
    const messages = Array.from({ length: 23 }, (_, i) => ({
      id: 'id-' + i,
      body: { i, key: '☀' },
      attributes: i % 3 === 0 ? { text: 'hello', n: 10 + i, flag: true } : undefined,
      delaySeconds: i % 4,
      groupId: 'g' + (i % 3),
      deduplicationId: i % 5 === 1 ? 'fixed-' + i : undefined,
    }))
    const ids = []
    for (const m of messages) ids.push(await q.send(m))
    const batch = await q.sendBatch(messages)
    const size = await q.size()
    const receipts = []
    for (const maxMessages of [0, 1, 2, 15]) {
      const received = await q.receive({ maxMessages, visibilityTimeout: 10, waitTimeSeconds: 2 })
      for (const [i, r] of received.entries()) {
        receipts.push({
          id: r.id,
          body: r.body,
          receiptHandle: r.receiptHandle,
          attributes: r.attributes,
          receiveCount: r.receiveCount,
          sentTimestamp: r.sentTimestamp,
        })
        if (i === 1) await r.nack()
        await r.ack()
        await r.nack()
      }
    }
    await q.purge()
    await provider.deleteQueue(name)
    cases.push({ name, opts, messages, ids, batch, size, receipts })
  }
  await provider.close()
  process.stdout.write(
    JSON.stringify({ endpoint, names, cases, requests: requests.splice(0) }) + '\n',
  )
  await once(process.stdin, 'data')
  process.stdout.write(JSON.stringify(requests) + '\n')
  process.stdin.pause()
} finally {
  server.closeAllConnections()
  server.close()
}
