import { Readable, Writable } from 'node:stream'
import { mkdtemp, rm, symlink, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as core from '@molecule/api-uploads'
const folder = await mkdtemp(join(tmpdir(), 'uploads-'))
process.env.FILE_UPLOAD_PATH = join(folder, 'data')
try {
  const fs = await import('@molecule/api-uploads-filesystem')
  const { provider } = fs
  const types = [
    ...core.BLOCKED_UPLOAD_TYPES,
    ...core.INLINE_UPLOAD_TYPES,
    ' Image/PNG; charset=binary',
    ' application/SOAP+xml ',
    'text/ecmascript',
    'text/livescript',
    'text/jscript',
    'application/x-javascript1.2',
    'application/pdf',
    'video/mp4',
    'audio/ogg',
    'audio/',
    'image/bmp',
  ]
  const result = { types: [], files: [] }
  for (const type of types) {
    const refusal = core.blockedTypeRefusal({ mimeType: type })
    const headers = {}
    const response = new Writable({
      write(chunk, enc, next) {
        next()
      },
    })
    response.setHeader = (k, v) => (headers[k] = String(v))
    const options = { type, inline: true, filename: 'a% "🦉é;\r\n!.svg', size: 3 }
    await core.sendUpload(response, Readable.from(['abc']), options)
    result.types.push({
      type,
      options,
      headers,
      base: core.baseUploadType(type),
      inline: core.isInlineUploadType(type),
      blocked: core.isBlockedUploadType(type),
      error: refusal ? [refusal.errorKey, refusal.status, refusal.message] : null,
    })
  }
  core.setProvider(provider)
  await provider.ping()
  for (const mimeType of ['text/plain', 'text/html', 'image/svg+xml']) {
    const info = {
      mimeType,
      filename: 'x'.repeat(1025),
      encoding: '7bit',
      allowActiveTypes: mimeType === 'text/html',
    }
    let error = null
    const file = provider.upload(
      'avatar',
      Readable.from([Buffer.from('abc\0xyz')]),
      info,
      (e) => (error = e.message),
    )
    await file.uploadPromise
    let content = ''
    if (file.uploaded) {
      for await (const chunk of await provider.getFile(file.id)) content += chunk.toString()
      await provider.deleteFile(file.id)
    }
    const { fieldname, filename, encoding, mimetype, size, uploaded } = file
    result.files.push({
      info,
      error,
      content,
      metadata: { fieldname, filename, encoding, mimetype, size, uploaded },
      after: await provider.getFile(file.id),
    })
  }
  const link = '11111111-1111-1111-1111-111111111111'
  await symlink(
    join(process.env.FILE_UPLOAD_PATH, '.gitignore'),
    join(process.env.FILE_UPLOAD_PATH, link),
  )
  result.invalid = {}
  for (const id of ['../.gitignore', '.gitignore', link, link + '\n', '']) {
    result.invalid[id] = await provider.getFile(id)
    await provider.deleteFile(id)
  }
  result.ignore = await readFile(join(process.env.FILE_UPLOAD_PATH, link), 'utf8')
  console.log(JSON.stringify(result))
} finally {
  await rm(folder, { recursive: true, force: true })
}
