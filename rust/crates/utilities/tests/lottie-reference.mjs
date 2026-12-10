import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [, , module, payload, mode] = process.argv
const { createAnimationRenderer, toLottie } = await import(pathToFileURL(module))
for (const { doc, options, actual } of JSON.parse(payload)) {
  if (mode === 'options') {
    const renderer = createAnimationRenderer()
    if (actual.error) {
      assert.throws(() => renderer.renderAnimation(doc, options), { message: actual.error })
      continue
    }
    const job = renderer.renderAnimation(doc, options)
    assert.equal(job.format, actual.options.format)
    assert.equal(job.totalFrames, actual.options.totalFrames)
    if (actual.options.jobId) assert.equal(job.id, actual.options.jobId)
    if (job.format === 'lottie') {
      const result = JSON.parse((await job.done).buffer)
      assert.equal(result.fr, actual.options.fps)
      assert.equal(result.w, actual.options.width)
      assert.equal(result.h, actual.options.height)
    } else {
      await assert.rejects(job.done)
    }
    continue
  }
  const expected = JSON.parse(JSON.stringify(toLottie(doc, options)))
  assert.deepEqual(actual, expected)
}
