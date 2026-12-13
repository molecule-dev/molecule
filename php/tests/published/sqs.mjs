import { createHash } from 'node:crypto'
function field(s) {
  const bytes = Buffer.from(s)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(bytes.length)
  return Buffer.concat([size, bytes])
}
const attributeChecksum = createHash('md5')
  .update(Buffer.concat([field('count'), field('Number'), Buffer.from([1]), field('7')]))
  .digest('hex')
import { SQSClient } from '@aws-sdk/client-sqs'
import { createProvider } from '@molecule/api-queue-sqs'
const calls = []
const root = 'https://sqs.us-east-1.amazonaws.com/000000000000/'
const messages = [
  {
    MessageId: '1',
    MD5OfMessageAttributes: attributeChecksum,
    Body: '{"answer":42}',
    ReceiptHandle: 'first',
    Attributes: { SentTimestamp: '1735689600123', ApproximateReceiveCount: '3' },
    MessageAttributes: { count: { DataType: 'Number', StringValue: '7' } },
  },
  { MessageId: '2', Body: 'raw', ReceiptHandle: 'second' },
  { MessageId: '3', ReceiptHandle: 'third' },
]
SQSClient.prototype.send = async function (command) {
  const op = command.constructor.name.replace(/Command$/, '')
  const input = command.input
  const record = { op, input }
  calls.push(record)
  switch (op) {
    case 'ListQueues':
      return (record.response = { QueueUrls: [root + 'task', root + 'work.fifo'] })
    case 'GetQueueUrl':
      if (input.QueueName === 'auto' || input.QueueName === 'absent') {
        record.error = 'QueueDoesNotExist'
        throw Object.assign(Error('missing'), { name: record.error })
      }
      return (record.response = { QueueUrl: root + input.QueueName })
    case 'CreateQueue':
      return (record.response = { QueueUrl: root + input.QueueName })
    case 'GetQueueAttributes':
      return (record.response = {
        Attributes: {
          QueueArn: 'arn:aws:sqs:us-east-1:000000000000:dead',
          ApproximateNumberOfMessages: '42',
        },
      })
    case 'SendMessage':
      return (record.response = { MessageId: 'ok' })
    case 'SendMessageBatch':
      return (record.response = {
        Successful: input.Entries.map(({ Id }) => ({ Id, MessageId: 'batch-' + Id })),
      })
    case 'ReceiveMessage':
      return (record.response = { Messages: messages })
    default:
      return (record.response = {})
  }
}
const p = createProvider({ region: 'us-east-1', autoCreateQueues: true })
const queues = await p.listQueues()
const options = {
  visibilityTimeout: 12.7,
  messageRetentionSeconds: 600,
  maxMessageSize: 8192,
  deadLetterQueue: { name: 'dead', maxReceiveCount: 4 },
  fifo: true,
}
const q = await p.createQueue('work', options)
const message = {
  body: { key: '世界' },
  id: 'stable',
  groupId: 'group',
  attributes: { amount: 17, topic: 'orders', read: false },
}
const sent = await q.send(message)
const batch = Array.from({ length: 21 }, (_, i) => ({ ...message, id: 'msg-' + i, body: i }))
const ids = await q.sendBatch(batch)
const size = await q.size()
const empty = await q.receive({ maxMessages: 0 })
const received = await q.receive({ maxMessages: 42, visibilityTimeout: 8, waitTimeSeconds: 2 })
await received[0].ack()
await received[0].nack()
await received[1].nack()
await received[1].ack()
await q.purge()
await p.deleteQueue('work')
await p.queue('auto').send({ body: 'new', delaySeconds: 3 })
await p.queue('auto').size()
await p.close()
const strict = createProvider({ region: 'us-east-1' })
try {
  await strict.queue('absent').size()
} catch (e) {
  if (e.name !== 'QueueDoesNotExist') throw e
}
await strict.close()
console.log(
  JSON.stringify({ queues, options, message, sent, batch, ids, size, empty, received, calls }),
)
