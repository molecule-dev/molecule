import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [, , module, payload] = process.argv
const { RenderQueue } = await import(pathToFileURL(module))
let release
const ready = new Promise((resolve) => {
  release = resolve
})
const doc = { width: 32, height: 24, duration: 1, fps: 2, layers: [] }
const options = { width: 32, height: 24, fps: 2, totalFrames: 2, format: 'lottie' }
const queue = new RenderQueue({
  async runner(_doc, settings, _signal, progress) {
    progress(1)
    await ready
    return {
      buffer: Buffer.from(settings.jobId),
      contentType: 'application/json',
      extension: 'json',
      frameCount: 2,
    }
  },
})
const first = queue.submit(doc, { ...options, jobId: 'rust-first' }, 'rust-first')
const second = queue.submit(doc, { ...options, jobId: 'rust-second' }, 'rust-second')
const snapshots = () => [queue.snapshot(first.id), queue.snapshot(second.id)]
const pending = snapshots()
const cancelled = assert.rejects(second.done, { message: 'cancelled' })
assert.equal(queue.cancel(second.id), true)
await cancelled
release()
const result = await first.done
assert.deepEqual(
  {
    pending,
    completed: snapshots(),
    buffer: [...result.buffer],
    retained: [...queue.result(first.id).buffer],
  },
  JSON.parse(payload),
)
