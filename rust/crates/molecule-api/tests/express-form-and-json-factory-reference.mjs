import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function casesFromProvider() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { isMultipartBody, isUrlEncoded, jsonParserFactory, provider } = await import(published)
  const app = express()
  const echo = (req, res) => res.json(req.body)
  const length = (req, res) => res.json({ length: req.body.text.length })
  app.post('/form', provider, echo)
  app.post('/global', provider, length)
  app.post('/factory', jsonParserFactory(), length)
  app.post(
    '/lenient',
    jsonParserFactory({ strict: false, type: 'application/*+json', limit: 512 }),
    echo,
  )
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).end())
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`
    const encoded = 'application/x-www-form-urlencoded'
    const json = 'application/json'
    const customJson = 'application/vnd.rust+json'
    const cases = []
    for (const [route, contentType, input, status, expected] of [
      [
        'form',
        `${encoded}; charset=UTF-8`,
        'a=4&b=true&c=%5B1%2C2%5D&a=5&space=first+last&empty=&extra',
        200,
        { a: 5, b: true, c: [1, 2], space: 'first last', empty: '', extra: '' },
      ],
      [
        'form',
        encoded,
        '=value&plain&empty=&odd%20name=2',
        200,
        { '': 'value', plain: '', empty: '', 'odd name': 2 },
      ],
      ['form', encoded, 'reject=%ZZ', 400, 'middleware.error.badRequest'],
      ['form', `${encoded}; charset=iso-8859-1`, 'word=%E9&c=%80', 200, { word: 'é', c: '\u0080' }],
      ['form', `${encoded}; charset=rust-unknown`, 'word=%E9', 400, 'middleware.error.badRequest'],
      ['form', `${encoded}; charset`, 'word=rust', 400, 'middleware.error.badRequest'],
      ['form', encoded, 'word=%FF', 200, { word: '�' }],
      ['form', encoded, `${'r'.repeat(101)}=ok`, 413, 'middleware.error.payloadTooLarge'],
      ['global', json, 100 * 1024, 200, { length: 100 * 1024 }],
      ['factory', json, 100 * 1024, 413],
      ['factory', json, 16, 200, { length: 16 }],
      ['lenient', customJson, '"rust primitive"', 200, 'rust primitive'],
      ['lenient', customJson, 512, 413],
    ]) {
      const body = typeof input === 'number' ? JSON.stringify({ text: 'r'.repeat(input) }) : input
      const response = await fetch(`${base}/${route}`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body,
        signal: AbortSignal.timeout(4000),
      })
      assert.equal(response.status, status, route)
      const value = status === 200 || route === 'form' ? await response.json() : null
      if (route === 'form' && status !== 200) assert.equal(value.errorKey, expected)
      else if (status === 200) assert.deepEqual(value, expected)
      cases.push({ route, contentType, input, status, value })
    }
    const media = [
      undefined,
      encoded,
      `${encoded.toUpperCase()}; charset=UTF-8`,
      `${encoded} `,
      'Multipart/form-data; boundary=rust',
      'multipart/mixed',
      'text/plain',
    ]
    return {
      cases,
      media: media.map((value) => ({
        contentType: value ?? null,
        form: isUrlEncoded(value),
        multipart: isMultipartBody(value),
      })),
    }
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

try {
  process.stdout.write(JSON.stringify(await casesFromProvider()))
} catch (error) {
  process.stderr.write(
    `Published Express form and JSON factory verification failed (${error.name})\n`,
  )
  process.exitCode = 1
}
