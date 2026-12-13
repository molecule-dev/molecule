import { Readable, Writable } from 'node:stream'
import * as api from '@molecule/api-uploads'
import { setParsedUploads } from '@molecule/api-middleware-body-parser'
import { bond } from '@molecule/api-bond'
bond('logger', { warn: () => {}, debug: () => {} })
const types = [
  ...api.BLOCKED_UPLOAD_TYPES,
  ...api.INLINE_UPLOAD_TYPES,
  ' Image/PNG ; charset=UTF-8',
  'image/svg+xml;foo=1',
  'Text/HTML',
  'application/foo+xml',
  'text/x-livescript',
  'text/ecmascript',
  'image/jpg',
  'audio/ogg',
  'audio/',
  'video/webm; codecs=vp8',
  'video/+2',
  'audio/ab cd',
  'audio/html',
  'text/jscript',
  'foo/barjavascript',
  'foo',
  '',
]
const values = []
for (const type of types) {
  const e = api.blockedTypeRefusal({ mimeType: type })
  values.push({
    type,
    base: api.baseUploadType(type),
    blocked: api.isBlockedUploadType(type),
    inline: api.isInlineUploadType(type),
    error: e && [e.name, e.status, e.errorKey, e.message, e.values],
    allowed: api.blockedTypeRefusal({ mimeType: type, allowActiveTypes: true }),
  })
}
const responses = []
for (const type of types)
  for (const filename of [undefined, 'a%\"\\b\r\n café😀.png', 'x'.repeat(199) + '😀.zip']) {
    const headers = {}
    const output = []
    const res = new Writable({
      write(chunk, encoding, cb) {
        output.push(chunk)
        cb()
      },
    })
    res.setHeader = (k, v) => (headers[k.toLowerCase()] = String(v))
    const options = { type, filename, inline: !!filename, size: 6 }
    await api.sendUpload(res, Readable.from(['abc', 'def']), options)
    responses.push({ options, headers, body: Buffer.concat(output).toString() })
  }
let missing, listed
try {
  api.getProvider()
} catch (e) {
  missing = e.message
}
try {
  api.receiveUploads({ field: 'file', types: ['text/html'] })
} catch (e) {
  listed = e.message
}
const req = {}
const deleted = []
api.setProvider({
  deleteFile: async (id) => {
    deleted.push(id)
    if (id === 'keep') throw Error('failed')
  },
})
for (const field of ['a', 'b'])
  setParsedUploads(req, field, [
    { fieldname: field, id: field },
    { fieldname: field, id: 'keep' },
  ])
const files = api.getUploads(req)
await api.discardUploads(req)
console.log(
  JSON.stringify({
    values,
    responses,
    missing,
    listed,
    deleted,
    files,
    remaining: api.getUploads(req),
    aborted: new api.UploadAbortedError().message,
  }),
)
