import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const boundary = 'rust-multipart-contract'
const multipart = `multipart/form-data; boundary=${boundary}`
const field = (name, value) =>
  `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
const file = (name, value, mime = 'text/plain') =>
  `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="client/rust.txt"\r\nContent-Type: ${mime}\r\n\r\n${value}\r\n`
const data = (...parts) => `${parts.join('')}--${boundary}--\r\n`

async function casesFromProvider() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { provider, uploadParserFactory } = await import(published)
  const { getParsedUploads } = await import(
    new URL('../../api-middleware-body-parser/dist/index.js', published)
  )
  const app = express()
  let nextId = 0
  const storage = () => ({
    upload(_field, stream, info) {
      const uploaded = { id: `rust-${nextId++}`, name: info.filename, mime: info.mimeType, size: 0 }
      uploaded.uploadPromise = (async () => {
        for await (const chunk of stream) uploaded.size += chunk.length
      })()
      uploaded.abort = () => stream.destroy()
      return uploaded
    },
    abortUpload(uploaded) {
      uploaded.abort()
    },
    async deleteFile() {},
  })
  for (const [route, required] of [
    ['required', true],
    ['optional', false],
  ]) {
    const parser = uploadParserFactory({
      field: 'photo',
      maxFileBytes: 5,
      maxFiles: 1,
      maxFields: 2,
      maxFieldBytes: 5,
      types: ['text/*'],
      required,
      storage,
    })
    app.post(`/${route}`, provider, parser, (req, res) => {
      const files = getParsedUploads(req, 'photo').map(({ name, mime, size }) => ({
        name,
        mime,
        size,
      }))
      res.status(201).json({ fields: req.body, files })
    })
  }
  app.use((error, _req, res, _next) =>
    res.status(error.status ?? 500).json({ error: 'Unexpected fixture error' }),
  )
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}`
    const cases = []
    for (const [route, contentType, input, status, expected] of [
      [
        'required',
        multipart,
        data(field('rust-long-field-name', 'hello'), file('photo', '12345')),
        201,
        {
          fields: { 'rust-long-field-name': 'hello' },
          files: [{ name: 'rust.txt', mime: 'text/plain', size: 5 }],
        },
      ],
      [
        'optional',
        multipart,
        data(field('label', 'first'), field('label', 'last')),
        201,
        { fields: { label: 'last' }, files: [] },
      ],
      ['required', multipart, data(field('label', 'hello')), 400, 'middleware.error.fileMissing'],
      ['required', multipart, data(file('wrong', '12345')), 400, 'middleware.error.unexpectedFile'],
      ['required', multipart, data(file('photo', '123456')), 413, 'middleware.error.fileTooLarge'],
      [
        'required',
        multipart,
        data(file('photo', '1'), file('photo', '2')),
        413,
        'middleware.error.tooManyFiles',
      ],
      [
        'required',
        multipart,
        data(file('photo', '1', 'image/png')),
        415,
        'middleware.error.fileTypeNotAllowed',
      ],
      [
        'optional',
        multipart,
        data(field('label', 'longer')),
        413,
        'middleware.error.payloadTooLarge',
      ],
      [
        'optional',
        multipart,
        data(field('one', '1'), field('two', '2'), field('three', '3')),
        413,
        'middleware.error.payloadTooLarge',
      ],
      ['required', 'multipart/form-data', 'rust fixture', 400, 'middleware.error.badRequest'],
      ['required', 'text/plain', 'rust fixture', 415, 'middleware.error.notMultipart'],
    ]) {
      const response = await fetch(`${url}/${route}`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: input,
        signal: AbortSignal.timeout(4000),
      })
      assert.equal(response.status, status)
      const value = await response.json()
      if (typeof expected === 'string') assert.equal(value.errorKey, expected)
      else assert.deepEqual(value, expected)
      cases.push({ required: route === 'required', contentType, input, status, value })
    }
    return cases
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

try {
  process.stdout.write(JSON.stringify(await casesFromProvider()))
} catch (error) {
  process.stderr.write(`Published Express multipart verification failed (${error.name})\n`)
  process.exitCode = 1
}
