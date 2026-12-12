import { createProvider, encodeMirrorId, decodeMirrorId } from '@molecule/api-uploads-mirror'
import { Readable } from 'node:stream'
const copies = [
  { target: 'first', id: 'α.test' },
  { target: 'second', id: 'A/B' },
]
const failures = []
const errors = []
const seen = []
let failing = ''
function target(name, required) {
  const id = copies.find((c) => c.target === name).id
  return {
    name,
    required,
    provider: {
      upload(fieldname, stream, info) {
        const f = {
          id,
          fieldname,
          filename: info.filename,
          encoding: info.encoding,
          mimetype: info.mimeType,
          size: 0,
          uploaded: false,
        }
        f.uploadPromise = (async () => {
          for await (const chunk of stream) f.size += chunk.length
          if (failing === name) throw Error('offline')
          f.uploaded = true
        })()
        return f
      },
      async deleteFile(key) {
        seen.push(['delete', name, key])
      },
      async abortUpload(file) {
        seen.push(['abort', name, file.id])
      },
      async getFile(key) {
        seen.push(['get', name, key])
        if (name === failing) throw Error('offline')
        return Readable.from([name])
      },
      async headFile(key) {
        return name === 'first' ? { key } : null
      },
    },
  }
}
const first = target('first', true),
  second = target('second', false)
const onTargetFailure = (e) => failures.push([e.target, e.operation, e.error.message])
for (const targets of [[], [first, first], [{ name: 'bad name' }], [{ name: 'absent' }]]) {
  try {
    createProvider({ targets })
  } catch (e) {
    errors.push(e.message)
  }
}
const p = createProvider({ targets: [first, second], onTargetFailure })
const id = encodeMirrorId(copies)
const ids = [
  id,
  encodeMirrorId(copies.toReversed()),
  encodeMirrorId([copies[0], copies[0]]),
  encodeMirrorId([]),
  encodeMirrorId([{ target: 'bad!', id: 'x' }]),
  'mir1.???',
  'legacy',
].map((value) => [value, decodeMirrorId(value), p.isMirrorId(value)])
const ops = []
for (const failure of ['', 'first', 'second']) {
  failing = failure
  const file = p.upload(
    'part',
    Readable.from([Buffer.from('abc'), Buffer.from('xyz')]),
    { filename: 'note', encoding: '7bit', mimeType: 'text/plain' },
    () => {},
  )
  let result
  try {
    await file.uploadPromise
    result = { id: file.id, size: file.size, uploaded: file.uploaded }
  } catch (e) {
    result = e.message
  }
  ops.push({ failure, result, seen: seen.splice(0), failures: failures.splice(0) })
}
failing = 'first'
const reads = []
for (const key of [ids[1][0], 'legacy']) {
  let value = ''
  for await (const chunk of await p.getFile(key)) value += chunk
  reads.push({ key, value, seen: seen.splice(0), failures: failures.splice(0) })
}
await p.deleteFile(ids[1][0])
await p.abortUpload({ id })
console.log(
  JSON.stringify({
    id,
    ids,
    ops,
    reads,
    errors,
    targets: p.targets,
    locations: await p.locate(id),
    seen,
  }),
)
