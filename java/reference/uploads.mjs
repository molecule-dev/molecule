import * as uploads from '@molecule/api-uploads'
import { Readable, Writable } from 'node:stream'
import { setUploadParserFactory, setParsedUploads } from '@molecule/api-middleware-body-parser'
import { bond } from '@molecule/api-bond'
const data = { rows: [], events: [] }
const failure = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}
data.absent = [
  uploads.hasProvider(),
  failure(() => uploads.getProvider()),
  new uploads.UploadAbortedError().message,
]
for (const type of [
  ...uploads.BLOCKED_UPLOAD_TYPES,
  ...uploads.INLINE_UPLOAD_TYPES,
  'image/bmp',
  'image/jpeg; charset=utf-8',
  ' Text/HTML; foo=1',
  'Audio/x-vorbis',
  'video/quicktime',
  'video/evil?',
  'text/ECMAScript',
  'application/atom+XML',
  'audio/something+xml',
  'text/plain; charset=UTF-8',
  'application/x-javascript1.2',
  'image/jpg',
  'text/jscript',
  'application/livescript',
  'foo',
  '',
]) {
  for (const inline of [false, true])
    for (const filename of [
      undefined,
      '',
      'résumé (1)! 🌈.txt',
      'a\\b"%\r\n~\'*',
      'x'.repeat(199) + '🌿',
    ]) {
      const headers = {}
      const chunks = []
      const out = new Writable({
        write(chunk, _, next) {
          chunks.push(chunk)
          next()
        },
      })
      out.setHeader = (k, v) => (headers[k] = v)
      await uploads.sendUpload(out, Readable.from([Buffer.from([1, 0, 255])]), {
        filename,
        type,
        inline,
        size: inline ? 3 : undefined,
      })
      const refusal = uploads.blockedTypeRefusal({ mimeType: type, allowActiveTypes: inline })
      data.rows.push({
        type,
        inline,
        filename,
        headers,
        bytes: Buffer.concat(chunks).toString('hex'),
        blocked: uploads.isBlockedUploadType(type),
        base: uploads.baseUploadType(type),
        safe: uploads.isInlineUploadType(type),
        refusal: refusal
          ? [refusal.errorKey, refusal.message, refusal.status, refusal.values]
          : null,
        listed: failure(() =>
          uploads.receiveUploads({ field: 'field', types: [type], allowActiveTypes: inline }),
        ),
      })
    }
}
bond('logger', {
  warn: (msg) => data.events.push(['warn', msg]),
  debug: (msg) => data.events.push(['debug', msg]),
})
let store
setUploadParserFactory((options) => () => {
  store = options.storage()
})
const req = {}
for (const active of [false, true]) {
  const handler = uploads.receiveUploads({ field: 'field', allowActiveTypes: active })
  uploads.setProvider({
    upload: (field, stream, info, onError) => {
      data.events.push([field, !!info.allowActiveTypes])
      const e = uploads.blockedTypeRefusal(info)
      if (e) onError(e)
      return { id: 'x' }
    },
    abortUpload: (file) => data.events.push(['abort', file.id]),
    deleteFile: async (id) => {
      if (id === 'bad') throw Error('failure')
      data.events.push(['delete', id])
    },
  })
  handler(req, {}, () => {})
  for (let i = 0; i < 2; i++)
    store.upload('field', null, { mimeType: 'text/html' }, (err) =>
      data.events.push(['refused', err.status]),
    )
  store.abortUpload({ id: 'abort' })
  await store.deleteFile('gone')
}
setParsedUploads(req, 'images', [
  { fieldname: 'images', id: 'ok' },
  { fieldname: 'images', id: 'bad' },
])
setParsedUploads(req, 'assets', [{ fieldname: 'assets', id: 'other' }])
await uploads.discardUploads(req)
data.left = uploads.getUploads(req).map((f) => f.id)
console.log(JSON.stringify(data))
