import { pathToFileURL } from 'node:url'

const {
  createDeferred,
  createMockCache,
  createMockEmail,
  createMockLogger,
  createMockQueue,
  createSpy,
  expectThrows,
  randomEmail,
  randomString,
  randomUUID,
  waitFor,
} = await import(pathToFileURL(process.env.MOLECULE_TEST_FIXTURES_JS_MODULE))

const pending = createDeferred()
pending.resolve(42)
const rejected = createDeferred()
rejected.reject(new TypeError('rust-rejected'))
const error = await expectThrows(() => rejected.promise, TypeError)
let polls = 0
await waitFor(() => ++polls === 3, { timeout: 100, interval: 1 })
const spy = createSpy((value) => {
  if (value < 0) throw new Error('rust-spy-failure')
  return value + 1
})
spy(8)
await expectThrows(() => spy(-1))
const calls = spy.calls.map((call) => [call.args[0], call.result ?? null])
spy.reset()

const email = createMockEmail()
let failedOnce = false
const message = {
  from: 'rust-sender@example.test',
  to: ['rust-one@example.test', { name: 'Rust Fixture', address: 'rust-two@example.test' }],
  subject: 'rust-message',
}
email.failNext(new Error('rust-email-failure'))
try {
  await email.sendMail(message)
} catch (error) {
  failedOnce = error.message === 'rust-email-failure'
}
const sent = await email.sendMail(message)
const count = email.sentMessages.length
email.reset()

const logger = createMockLogger()
const details = { code: 'rust-listen' }
logger.info('rust-info')
logger.warn('rust-warn', details)
const warnings = logger.getLogsByLevel('warn').map((entry) => [entry.message, entry.args[0]])
logger.reset()

const cache = createMockCache()
await cache.setMany(
  [
    ['rust-first', 9],
    ['rust-second', 12],
  ],
  { tags: ['rust-shared-tag'] },
)
const batch = [...(await cache.getMany(['rust-first', 'rust-absent', 'rust-second']))]
const hit = await cache.getOrSet('rust-first', async () => 99)
await cache.invalidateTag('rust-shared-tag')
const miss = await cache.getOrSet('rust-first', async () => 20)
const deleted = await cache.deleteMany(['rust-first', 'rust-second'])

const records = createMockCache()
await records.set('rust-null', null, { ttl: 0, tags: ['rust-old-tag'] })
await records.close()
const retainedNull = (await records.has('rust-null')) && (await records.get('rust-null')) === null
await records.set('rust-null', 4, { tags: ['rust-new-tag'] })
await records.set('rust-other', 5)
const entries = [...records.store].map(([key, entry]) => [key, entry.value, entry.tags ?? []])
await records.invalidateTag('rust-old-tag')
const afterInvalidatingOldTag = [...records.store.keys()]
await records.clear()
const afterClearing = records.store.size

const queues = createMockQueue()
const queue = queues.queue('codex-test-rust-mock-comparison')
const ids = await queue.sendBatch([
  { id: 'rust-delivery-one', body: 1 },
  { id: 'rust-delivery-two', body: 2 },
])
const deliveries = await queue.receive({ maxMessages: 2 })
const size = await queue.size()
await deliveries[0].ack()
await deliveries[1].nack()
const [remaining] = await queue.receive({ maxMessages: 1 })
await remaining.ack()
const after = await queue.size()
queues.reset()

const firstName = 'codex-test-rust-mock-first'
const secondName = 'codex-test-rust-mock-second'
const detached = queues.queue(firstName)
await queues.createQueue(secondName)
await detached.send({ id: 'rust-before-subscribe', body: 1 })
const events = []
const unsubscribe = detached.subscribe((message) => events.push(message.id))
await detached.send({ id: 'rust-after-subscribe', body: 2 })
await new Promise(setImmediate)
unsubscribe()
await detached.send({ id: 'rust-after-unsubscribe', body: 3 })
const peek = (await detached.receive({ maxMessages: 2 })).map((message) => message.id)
const again = await detached.receive({ maxMessages: 2 })
const repeated = again.map((message) => message.receiptHandle)
await again[0].nack()
await again[1].ack()
const remainingIds = detached.messages.map((message) => message.id)
const insertionOrder = await queues.listQueues()
await queues.close()
const afterClose = await queues.listQueues()
await queues.deleteQueue(firstName)
const recreated = queues.queue(firstName)
const recreatedSize = await recreated.size()
await recreated.send({ id: 'rust-new-handle', body: 4 })
queues.reset()
const oldHandleSize = await detached.size()
const recreatedSizeAfterReset = await recreated.size()
await detached.purge()

process.stdout.write(
  JSON.stringify({
    helpers: {
      deferred: await pending.promise,
      rejection: error.message,
      polls,
      calls,
      resetCalls: spy.callCount,
      randomEmail: /^[a-z0-9]{8}@test[.]molecule[.]dev$/i.test(randomEmail()),
      randomString: /^[a-z0-9]{12}$/i.test(randomString(12)),
      randomUuid: /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
        randomUUID(),
      ),
    },
    email: {
      failedOnce,
      count,
      reset: email.sentMessages.length,
      accepted: sent.accepted,
      rejected: sent.rejected,
      response: sent.response,
      mockMessageId: /^mock-[a-f0-9-]{36}$/i.test(sent.messageId),
    },
    logger: { warnings, reset: logger.logs.length },
    cache: { batch, hit, miss, deleted },
    cacheSemantics: { retainedNull, entries, afterInvalidatingOldTag, afterClearing },
    queue: { ids, size, remaining: remaining.body, after, reset: await queues.listQueues() },
    queueSemantics: {
      peek,
      repeated,
      events,
      remainingIds,
      insertionOrder,
      afterClose,
      recreatedSize,
      oldHandleSize,
      recreatedSizeAfterReset,
      afterPurge: await detached.size(),
    },
  }),
)
