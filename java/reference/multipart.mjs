import express from 'express'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setUploadParserFactory } from '@molecule/api-middleware-body-parser'
import { uploadParserFactory } from '@molecule/api-middleware-body-parser-express'
import { setProvider, receiveUploads, getUploads } from '@molecule/api-uploads'
import { bond } from '@molecule/api-bond'
bond('logger', { debug() {}, warn() {}, error() {}, info() {} })
process.env.FILE_UPLOAD_PATH = await mkdtemp(join(tmpdir(), 'uploads-test-'))
setProvider((await import('@molecule/api-uploads-filesystem')).provider)
setUploadParserFactory(uploadParserFactory)
const app = express()
app.post(
  '/submit',
  receiveUploads({
    field: 'asset',
    types: ['image/*', 'text/plain'],
    maxFiles: 2,
    maxFileBytes: 8,
    maxFieldBytes: 6,
    maxFields: 2,
  }),
  (req, res) => {
    res.status(req.body.fail ? 422 : 200).json({
      fields: req.body,
      files: getUploads(req).map(({ filename, fieldname, mimetype, size, encoding, uploaded }) => ({
        filename,
        fieldname,
        mimetype,
        size,
        encoding,
        uploaded,
      })),
    })
  },
)
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const row = []
const file = (data = '123', type = 'image/png', name = 'asset') => ({ data, type, name })
const field = (data = 'a', name = 'title') => ({ data, name })
try {
  for (const parts of [
    null,
    [],
    [field()],
    [file()],
    [file('')],
    [file('12345678')],
    [file('123456789')],
    [file('abc', 'application/xml')],
    [file('abc', 'image/svg+xml')],
    [file('x', 'image/jpeg', 'photo')],
    [file('abc', 'text/plain'), field('123456')],
    [field('1234567'), file()],
    [field(), field(), field(), file()],
    [file(), file()],
    [file(), file(), file()],
    [file(), file('a', 'image/svg+xml')],
    [file(), field('yes', 'fail')],
    [field('old'), field('new'), file()],
  ]) {
    const boundary = 'javaUploadTest'
    const type = parts ? 'multipart/form-data; boundary=' + boundary : 'application/json'
    const body = parts
      ? parts
          .map(
            ({ data, type, name }) =>
              `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${type ? '; filename="file.txt"\r\nContent-Type: ' + type : ''}\r\n\r\n${data}\r\n`,
          )
          .join('') + `--${boundary}--\r\n`
      : '{}'
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/submit', {
      method: 'POST',
      headers: { 'content-type': type },
      body,
    })
    row.push({ type, body, status: res.status, result: await res.json() })
  }
  console.log(JSON.stringify(row))
} finally {
  server.close()
  await rm(process.env.FILE_UPLOAD_PATH, { recursive: true, force: true })
}
