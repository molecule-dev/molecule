import { pathToFileURL } from 'node:url'

const [modulePath, mediaRoot, outputDir, requestJson] = process.argv.slice(2)
const vendor = pathToFileURL(modulePath)
const {
  createCancelRenderHandler,
  createEnqueueRenderHandler,
  createGetRenderStatusHandler,
  createMemoryJobStore,
  setJobStore,
} = await import(vendor)
const { createProvider } = await import(new URL('../../api-queue-memory/dist/index.js', vendor))
const { setProvider } = await import(new URL('../../api-queue/dist/index.js', vendor))
const queue = createProvider()
setProvider(queue)
setJobStore(createMemoryJobStore())
const submit = createEnqueueRenderHandler({ mediaRoot, outputDir })
const read = createGetRenderStatusHandler()
const cancel = createCancelRenderHandler()

async function send(handler, request) {
  let status
  let json
  await handler(request, {
    setStatus(value) {
      status = value
    },
    sendJson(value) {
      json = value
    },
  })
  return [status, json]
}

try {
  const unknown = { params: { id: 'rust-unknown-video' } }
  const missing = [
    await send(read, unknown),
    await send(cancel, unknown),
    await send(read, unknown),
  ]
  const body = JSON.parse(requestJson)
  const rejected = []
  for (const source of [
    '../rust-outside.mp4',
    'https://example.invalid/rust-video.mp4',
    'rust-absent.mp4',
  ]) {
    const changed = structuredClone(body)
    changed.video.tracks[0].clips[0].source = source
    rejected.push(await send(submit, { body: changed }))
  }
  const [status, ticket] = await send(submit, { body })
  const request = { params: { id: ticket.jobId } }
  const [delivery] = await queue.queue(ticket.queueName).receive()
  const { timeline, options } = delivery.body
  await delivery.ack()
  const queued = await send(read, request)
  const [cancelStatus, cancelled] = await send(cancel, request)
  const [, persisted] = await send(read, request)
  console.log(
    JSON.stringify({
      missing,
      rejected,
      enqueue: [status, ticket.status, ticket.queueName],
      queued,
      cancel: [cancelStatus, cancelled.status, new Date(cancelled.finishedAt).toISOString().length],
      persists: persisted.status === cancelled.status,
      proof: [
        timeline.tracks[0].clips[0].source,
        options.codec,
        options.format,
        options.fps,
        options.crf,
        Boolean(options.allowRemoteSources),
      ],
    }),
  )
} finally {
  await queue.close()
}
