import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mock } from 'node:test'
import { pathToFileURL } from 'node:url'

const packages = join(process.argv[2], 'node_modules', '@molecule')
const load = (name) => import(pathToFileURL(join(packages, name, 'dist/index.js')).href)
const { createProvider } = await load('api-queue-memory')
const { setLevel, setLogger } = await load('api-logger')

const levels = []
setLevel('warn')
setLogger({
  trace() {},
  debug() {},
  info() {},
  warn() {
    levels.push('warn')
  },
  error() {
    levels.push('error')
  },
})

mock.timers.enable({ apis: ['Date'], now: 0 })
const retryDelay = 2
const provider = createProvider({ maxReceiveCount: 1, redeliveryDelaySeconds: retryDelay })
try {
  const deadLetterQueue = { name: 'rust-memory-log-dead-letter', maxReceiveCount: 1 }
  const dead = provider.queue(deadLetterQueue.name)
  const routed = await provider.createQueue('rust-memory-log-routed', { deadLetterQueue })
  const dropped = await provider.createQueue('rust-memory-log-dropped')
  for (const queue of [routed, dropped]) {
    await queue.send({ body: { fixture: 'rust-queue-payload' } })
    const [message] = await queue.receive()
    assert.equal(message.receiveCount, 1)
    await message.nack()
    assert.deepEqual(await queue.receive(), [])
    assert.equal(await queue.size(), 1)
    assert.equal(await dead.size(), queue === routed ? 0 : 1)
    mock.timers.tick(retryDelay * 1000)
    assert.deepEqual(await queue.receive(), [])
    assert.equal(await queue.size(), 0)
  }
  assert.deepEqual(levels, ['warn', 'error'])
  assert.equal(await dead.size(), 1)
} finally {
  await provider.close()
  mock.timers.reset()
}
