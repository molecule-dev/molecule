import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [module, root, receipt] = process.argv.slice(2)
process.env.FILE_UPLOAD_PATH = root
const { getFileStream, provider } = await import(pathToFileURL(module))
const payload = 'rust published filesystem fixture'
const info = { filename: '🦀'.repeat(1_000), encoding: '7bit', mimeType: 'text/plain' }
const failures = []
const start = (stream, options = info) =>
  provider.upload('rust-file', stream, options, (error) => failures.push(error))

await provider.ping()
const uploaded = start(Readable.from([payload]))
await uploaded.uploadPromise
assert.match(uploaded.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
const readBack = await text(await provider.getFile(uploaded.id))
const strictReadBack = await text(getFileStream(uploaded.id))
const metadata = {
  fieldname: uploaded.fieldname,
  filename: uploaded.filename.toWellFormed(),
  encoding: uploaded.encoding,
  mimetype: uploaded.mimetype,
  size: uploaded.size,
  uploaded: uploaded.uploaded,
}
await provider.deleteFile(uploaded.id)
const deleted = (await provider.getFile(uploaded.id)) === null
let missingDelete = false
await assert.rejects(provider.deleteFile(uploaded.id), (error) => {
  missingDelete = error.code === 'ENOENT'
  return missingDelete
})

const directory = randomUUID()
const link = randomUUID()
const outside = join(dirname(root), 'rust-outside-fixture')
await mkdir(join(root, directory))
await writeFile(outside, 'rust owned fixture')
await symlink(outside, join(root, link))
const refusedLookups = []
for (const id of ['../rust-outside-fixture', directory, link]) {
  refusedLookups.push((await provider.getFile(id)) === null)
  await provider.deleteFile(id)
}
assert.equal((await stat(outside)).size, 'rust owned fixture'.length)

const active = start(Readable.from([payload]), { ...info, mimeType: 'image/svg+xml' })
const activeRefused = !active.uploaded && failures.length === 1
const stream = new PassThrough()
const cancelled = start(stream)
const rejected = assert.rejects(cancelled.uploadPromise, { name: 'UploadAbortedError' })
const closed = once(cancelled.upload, 'close')
stream.write('rust incomplete upload')
provider.abortUpload(cancelled)
stream.end()
await rejected
await closed
const deadline = Date.now() + 3_000
while ((await readdir(root)).includes(cancelled.id) && Date.now() < deadline) {
  await delay(20)
}
const cancelledCleanly = !(await readdir(root)).includes(cancelled.id) && failures.length === 1

await writeFile(
  receipt,
  JSON.stringify({
    metadata,
    readBack,
    strictReadBack,
    deleted,
    missingDelete,
    refusedLookups,
    activeRefused,
    cancelledCleanly,
  }),
)
