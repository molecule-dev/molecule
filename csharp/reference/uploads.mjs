import { text as readStdin } from 'node:stream/consumers'
import { Readable, Writable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setUploadParserFactory } from '@molecule/api-middleware-body-parser'
import {
  uploadParserFactory,
  acceptsType,
  formatByteLimit,
} from '@molecule/api-middleware-body-parser-express'
import * as api from '@molecule/api-uploads'
const { directory, csharpId } = JSON.parse(await readStdin(process.stdin))
process.env.FILE_UPLOAD_PATH = directory
const { provider, getFileStream } = await import('@molecule/api-uploads-filesystem')
const life = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  life.push(e.message)
}
api.setProvider(provider)
setUploadParserFactory(uploadParserFactory)
life.push(api.hasProvider(), api.getProvider() === provider)
await provider.ping()
const bytes = Buffer.from([0, 5, 170, 255, 42])
async function get(id) {
  const file = await provider.getFile(id)
  if (!file) return null
  const parts = []
  for await (const chunk of file) parts.push(chunk)
  return Buffer.concat(parts).toString('base64')
}
const peerData = await get(csharpId)
await provider.deleteFile(csharpId)
const file = provider.upload(
  'upload',
  Readable.from([bytes]),
  { filename: 'data', encoding: '7bit', mimeType: 'application/octet-stream' },
  (e) => {
    throw e
  },
)
await file.uploadPromise
const ids = []
for (const id of [
  '',
  'not-an-id',
  '../outside',
  '.gitignore',
  file.id.toUpperCase(),
  '00000000-0000-0000-0000-000000000000',
]) {
  const row = { id, read: await get(id) }
  try {
    await provider.deleteFile(id)
    row.deleted = true
  } catch (e) {
    row.error = e.code
  }
  try {
    getFileStream(id).destroy()
    row.streamError = null
  } catch (e) {
    row.streamError = e.message
  }
  ids.push(row)
}

// Verify abortUpload rejects with UploadAbortedError and leaves no file on disk.
let abortError = null
let onErrorCalled = false
const stalled = new Readable({ read() {} })
stalled.push(Buffer.from('partial'))
const pending = provider.upload(
  'upload',
  stalled,
  { filename: 'abort.bin', encoding: 'binary', mimeType: 'application/octet-stream' },
  () => {
    onErrorCalled = true
  },
)
const pendingPromise = pending.uploadPromise
provider.abortUpload(pending)
try {
  await pendingPromise
} catch (e) {
  abortError = { name: e.name, message: e.message, onErrorCalled }
}
for (let n = 0; n < 50 && readdirSync(directory).includes(pending.id); n++) {
  await new Promise((r) => setTimeout(r, 10))
}
abortError.leftOnDisk = readdirSync(directory).includes(pending.id)

// Verify actionable unwritable-dir error naming FILE_UPLOAD_PATH via a fresh subprocess.
const blocker = join(directory, 'blocker-file')
writeFileSync(blocker, 'x')
const badPath = join(blocker, 'sub')
let unwritableError = null
try {
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('@molecule/api-uploads-filesystem')"],
    {
      cwd: new URL('.', import.meta.url).pathname,
      env: { ...process.env, FILE_UPLOAD_PATH: badPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    },
  )
} catch (e) {
  const match = (e.stderr || '').match(/Error: (@molecule\/api-uploads-filesystem:[^\n]+)/)
  unwritableError = match ? match[1] : e.stderr
} finally {
  rmSync(blocker, { force: true })
}

const deliveries = [],
  types = [],
  forms = []
const kinds = [
  'image/png',
  'image/gif',
  ' IMAGE/JPEG ; charset=utf8',
  'image/avif',
  'image/webp',
  'image/svg+xml',
  'text/plain',
  'text/html',
  'text/xml',
  'text/javascript',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/xhtml+xml',
  'application/atom+xml',
  'application/ecmascript',
  'text/livescript',
  'text/jscript',
  'text/css',
  'application/pdf',
  'video/mp4',
  'audio/ogg',
  'audio/foo; x=y',
  'audio/a b',
  'audio/foo+bar',
  'application/octet-stream',
  '',
]
for (const type of kinds) {
  const refusal = api.blockedTypeRefusal({ mimeType: type })
  const entry = {
    type,
    base: api.baseUploadType(type),
    blocked: api.isBlockedUploadType(type),
    inline: api.isInlineUploadType(type),
    refusal: refusal?.message,
    accepted: acceptsType(['image/*', 'text/plain'], type),
  }
  try {
    api.receiveUploads({ field: 'upload', types: [type] })
  } catch (e) {
    entry.error = e.message
  }
  types.push(entry)
  for (const inline of [false, true])
    for (const filename of [
      undefined,
      '',
      'a.txt',
      '心🙂 test%.png',
      'a"\r\n\\;%',
      'a'.repeat(199) + '🙂',
    ]) {
      const headers = {},
        buffers = []
      const res = new Writable({
        write(chunk, encoding, cb) {
          buffers.push(chunk)
          cb()
        },
      })
      res.setHeader = (k, v) => (headers[k.toLowerCase()] = String(v))
      const options = { type, inline, filename, ...(filename ? { size: bytes.length } : {}) }
      await api.sendUpload(res, Readable.from([bytes]), options)
      deliveries.push({ options, headers, bytes: Buffer.concat(buffers).toString('base64') })
    }
}
function part(name, value, mime) {
  return (
    '--BOUND\r\nContent-Disposition: form-data; name="' +
    name +
    '"' +
    (mime ? '; filename="doc.txt"\r\nContent-Type: ' + mime : '') +
    '\r\n\r\n' +
    value +
    '\r\n'
  )
}
const good = part('upload', 'data', 'text/plain')
const field = part('value', '123')
const entries = [
  ['plain', good, {}, 'text/plain'],
  ['missing', field, {}],
  ['optional', field, { required: false }],
  ['field', field + good, {}],
  ['field2', field + part('value', 'second') + good, {}],
  ['badname', part('bad', 'oops', 'image/png'), {}],
  ['double', good + good, {}],
  ['multi', good + good, { maxFiles: 2 }],
  ['limit', good, { maxFileBytes: 4 }],
  ['over', good, { maxFileBytes: 3 }],
  ['fields', field + field + good, { maxFields: 1 }],
  ['fieldsize', field + good, { maxFieldBytes: 2 }],
  ['denied', good, { types: ['image/*'] }],
  ['wildcard', good, { types: ['text/*'] }],
  ['active', part('upload', 'abc', 'text/html'), {}],
  ['allowed', part('upload', 'abc', 'text/html'), { allowActiveTypes: true }],
  ['missing-boundary', '', {}, 'multipart/form-data'],
  ['cleanup', good, {}, {}, 400],
]
for (const [name, parts, config, type, status = 200] of entries) {
  const options = { field: 'upload', ...config }
  const body = parts + '--BOUND--\r\n'
  const contentType = typeof type === 'string' ? type : 'multipart/form-data; boundary=BOUND'
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    complete: true,
    headers: { 'content-type': contentType },
  })
  const res = Object.assign(new EventEmitter(), {
    statusCode: status,
    status(code) {
      this.statusCode = code
      return this
    },
  })
  const outcome = await new Promise((resolve, reject) => {
    res.json = (payload) => resolve({ status: res.statusCode, payload })
    api.receiveUploads(options)(req, res, (e) => {
      if (e) return reject(e)
      const files = api
        .getUploads(req)
        .map(({ fieldname, filename, mimetype, encoding, size, uploaded }) => ({
          fieldname,
          filename,
          mimetype,
          encoding,
          size,
          uploaded,
        }))
      resolve({ status, body: req.body, files })
    })
  })
  res.emit('finish')
  if (status < 400) await api.discardUploads(req)
  const remaining = () =>
    readdirSync(directory).filter((id) => id !== file.id && id !== '.gitignore')
  for (let n = 0; n < 100 && remaining().length; n++) await new Promise((r) => setTimeout(r, 10))
  if (remaining().length) throw Error('cleanup failed for ' + name)
  forms.push({ name, options, body, contentType, status, outcome })
}
const sizes = [0, 1, 1023, 1024, 1280, 1536, 1048576, 1999999].map((n) => [n, formatByteLimit(n)])
console.log(
  JSON.stringify({
    fileId: file.id,
    peerData,
    life,
    ids,
    abortError,
    unwritableError,
    types,
    deliveries,
    forms,
    sizes,
  }),
)
