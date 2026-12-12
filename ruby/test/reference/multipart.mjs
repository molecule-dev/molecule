import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import * as api from '@molecule/api-middleware-body-parser'
import {
  uploadParserFactory,
  acceptsType,
  formatByteLimit,
} from '@molecule/api-middleware-body-parser-express'
api.setUploadParserFactory(uploadParserFactory)
const rows = []
for (const mode of [
  'ok',
  'nonmultipart',
  'missing',
  'optional',
  'unexpected',
  'mime',
  'size',
  'tooMany',
  'fieldSize',
  'fields',
  'failedRoute',
  'removed',
  'redirect',
]) {
  const boundary = 'MoleculeBoundary'
  const field = mode === 'unexpected' ? 'extra' : 'photo'
  const file =
    '--' +
    boundary +
    '\r\nContent-Disposition: form-data; name="' +
    field +
    '"; filename="a.png"\r\nContent-Type: image/png\r\n\r\npixels\r\n'
  const text =
    '--' + boundary + '\r\nContent-Disposition: form-data; name="caption"\r\n\r\nhello\r\n'
  const raw =
    text.repeat(mode === 'fields' ? 2 : 1) +
    file.repeat(['missing', 'optional'].includes(mode) ? 0 : mode === 'tooMany' ? 2 : 1) +
    '--' +
    boundary +
    '--\r\n'
  const type = mode === 'nonmultipart' ? 'text/plain' : 'multipart/form-data; boundary=' + boundary
  const req = Object.assign(Readable.from([Buffer.from(raw)]), {
    complete: true,
    headers: { 'content-type': type, 'content-length': String(Buffer.byteLength(raw)) },
  })
  const stored = new Map()
  const storage = {
    upload(name, stream, info) {
      const id = 'item' + stored.size
      stored.set(id, [name, info.filename, info.mimeType, ''])
      stream.on('data', (chunk) => {
        if (stored.has(id)) stored.get(id)[3] += chunk
      })
      return { id }
    },
    abortUpload() {},
    deleteFile(id) {
      stored.delete(id)
    },
  }
  const config = {
    field: 'photo',
    required: mode !== 'optional',
    maxFileBytes: mode === 'size' ? 5 : 6,
    types: mode === 'mime' ? ['text/plain'] : ['image/*'],
    maxFields: mode === 'fields' ? 1 : 20,
    maxFieldBytes: mode === 'fieldSize' ? 4 : 64,
  }
  const status = ['failedRoute', 'removed'].includes(mode) ? 409 : mode === 'redirect' ? 302 : 201
  const result = await new Promise((resolve, reject) => {
    const res = Object.assign(new EventEmitter(), {
      statusCode: status,
      status(code) {
        this.statusCode = code
        return this
      },
      json(body) {
        resolve([this.statusCode, body])
      },
    })
    api.createUploadParser({ ...config, storage: () => storage })(req, res, (e) => {
      if (e) return reject(e)
      if (mode === 'removed') api.setParsedUploads(req, 'photo', [])
      res.emit('finish')
      resolve([status, req.body, api.getParsedUploads(req)])
    })
  })
  await new Promise((resolve) => setImmediate(resolve))
  rows.push({ mode, config, raw, type, status, result, stored: [...stored.values()] })
}
const sizes = [1, 1024, 1536, 1048576, 5500000].map((n) => [n, formatByteLimit(n)])
const types = ['image/*', 'image/png', 'text/*'].map((t) => [
  t,
  acceptsType([t], ' Image/PNG; charset=binary'),
])
console.log(JSON.stringify({ rows, sizes, types }))
