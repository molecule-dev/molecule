import { Readable, PassThrough } from 'node:stream'
import { readFile, mkdir, symlink } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { provider, getFileStream, uploadPath } from '@molecule/api-uploads-filesystem'
const rows = []
await provider.ping()
const ignore = await readFile(path.join(uploadPath, '.gitignore'), 'utf8')
const info = { filename: 'notes.txt', encoding: '7bit', mimeType: 'text/plain' }
const bytes = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('hex')
}
for (const input of [
  info,
  { ...info, filename: 'a'.repeat(1030), encoding: 'b'.repeat(1050), mimeType: 'x'.repeat(260) },
  { ...info, filename: null },
  { ...info, mimeType: 'image/svg+xml' },
]) {
  let error
  const file = provider.upload(
    'part',
    Readable.from([Buffer.from('abc'), Buffer.from([0, 255])]),
    input,
    (e) => {
      error = [e.status, e.errorKey, e.message]
    },
  )
  await file.uploadPromise
  const { id, ...saved } = file
  const row = { input, id, saved, error }
  if (saved.uploaded) {
    row.bytes = await bytes(await provider.getFile(id))
    row.stream = await bytes(getFileStream(id))
  }
  rows.push(row)
}
const missing = randomUUID()
const dir = randomUUID()
const link = randomUUID()
await mkdir(path.join(uploadPath, dir))
await symlink(path.join(uploadPath, rows[0].id), path.join(uploadPath, link))
const rejected = []
for (const id of ['../test', '.gitignore', missing, dir, link, rows[0].id.toUpperCase()]) {
  const row = { id, absent: (await provider.getFile(id)) === null }
  try {
    getFileStream(id)
  } catch (e) {
    row.error = e.message
  }
  try {
    await provider.deleteFile(id)
  } catch (e) {
    row.deletion = e.code
  }
  rejected.push(row)
}
const input = new PassThrough()
const pending = provider.upload('part', input, info, () => {})
const promise = pending.uploadPromise
input.write('first')
provider.abortUpload(pending)
let abort
try {
  await promise
} catch (e) {
  abort = e.message
}
console.log(JSON.stringify({ rows, rejected, ignore, abort }))
