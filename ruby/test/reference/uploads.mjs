import * as api from '@molecule/api-uploads'
import { Readable, Writable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const types = [
  'text/html',
  'TEXT/PLAIN; charset=UTF-8',
  'image/png',
  'image/svg+xml',
  'application/atom+xml',
  'application/x-ecmascript',
  'video/mp4',
  'audio/ogg',
  'application/pdf',
  'image/webp',
  'text/javascript',
  'application/octet-stream',
]
const rows = []
for (const type of types) {
  const headers = {}
  const output = new Writable({
    write(chunk, enc, next) {
      next()
    },
  })
  output.setHeader = (k, v) => (headers[k.toLowerCase()] = String(v))
  await api.sendUpload(output, Readable.from(['data']), {
    type,
    inline: true,
    size: 4,
    filename: 'fóo%"\\\r\n.png',
  })
  const refusal = api.blockedTypeRefusal({ mimeType: type })
  rows.push({
    type,
    headers,
    blocked: api.isBlockedUploadType(type),
    refusal: refusal ? [refusal.status, refusal.errorKey, refusal.message] : null,
  })
}
const errors = []
for (const fn of [
  api.getProvider,
  () => api.receiveUploads({ field: 'x', types: ['text/html'] }),
]) {
  try {
    fn()
  } catch (e) {
    errors.push(e.message)
  }
}
const path = mkdtempSync(join(tmpdir(), 'uploads-'))
process.env.FILE_UPLOAD_PATH = path
try {
  const fs = await import('@molecule/api-uploads-filesystem')
  api.setProvider(fs.provider)
  const store = api.getProvider()
  await store.ping()
  const info = { filename: 'my file.txt', encoding: '7bit', mimeType: 'text/plain' }
  const file = store.upload('photo', Readable.from([Buffer.from('hello')]), info, (e) => {
    throw e
  })
  await file.uploadPromise
  const stream = await store.getFile(file.id)
  let text = ''
  for await (const chunk of stream) text += chunk
  const invalid = await store.getFile('../invalid')
  await store.deleteFile(file.id)
  const removed = await store.getFile(file.id)
  const { id, ...metadata } = file
  console.log(
    JSON.stringify({
      errors,
      rows,
      info,
      metadata,
      text,
      invalid,
      removed,
      has: api.hasProvider(),
    }),
  )
} finally {
  rmSync(path, { force: true, recursive: true })
}
