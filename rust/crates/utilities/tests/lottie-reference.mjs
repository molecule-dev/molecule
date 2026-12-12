import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [, , module, payload, mode] = process.argv
const { createAnimationRenderer, makeStandardRunner, snapshotAtTime, toLottie } = await import(
  pathToFileURL(module)
)
for (const { doc, options, actual } of JSON.parse(payload)) {
  if (mode === 'sampling') {
    assert.deepEqual(snapshotAtTime(doc, options.time), actual)
    continue
  }
  if (mode === 'runner') {
    const encode = (format) => async (frames, settings) => {
      assert.deepEqual(settings, { fps: 2, width: 320, height: 200 })
      return Buffer.concat([Buffer.from(`rust-${format}`), ...frames])
    }
    const runner = makeStandardRunner({
      toLottie,
      snapshotAtTime,
      canvas: {
        async renderFrame(snapshot, settings) {
          assert.deepEqual(settings, { format: 'png', width: 320, height: 200 })
          const buffer = Buffer.alloc(8)
          buffer.writeDoubleLE(snapshot.layers[0].x)
          return { buffer }
        },
      },
      ffmpeg: { encodeMp4: encode('mp4'), encodeGif: encode('gif') },
    })
    const progress = []
    const result = await runner(doc, options, new AbortController().signal, (frame) =>
      progress.push(frame),
    )
    assert.deepEqual({ ...result, buffer: [...result.buffer], progress }, actual)
    continue
  }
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
