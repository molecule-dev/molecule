import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

async function casesFromProvider() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { provider, jsonParserFactory } = await import(published)
  const echo = (req, res) => res.json({ value: req.body, raw: req.rawBody })
  const app = express()
  app.post('/global', provider, echo)
  app.post('/factory', jsonParserFactory(), echo)
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).end())
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const source = { text: 'rust snow 雪' }
    const raw = JSON.stringify(source)
    const utf8 = Buffer.from(raw)
    const utf16 = Buffer.from(raw, 'utf16le')
    const utf16be = Buffer.from(utf16).swap16()
    const utf16bom = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])
    const malformedUtf8 = Buffer.concat([
      Buffer.from('{"text":"rust '),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ])
    const utf32 = Buffer.alloc([...raw].length * 4)
    Array.from(raw).forEach((character, index) =>
      utf32.writeUInt32LE(character.codePointAt(0), index * 4),
    )
    const cases = []
    for (const [route, charset, bytes, status, value] of [
      [
        'global',
        'utf-8',
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8]),
        200,
        { value: source, raw: `\uFEFF${raw}` },
      ],
      [
        'global',
        'utf-8',
        malformedUtf8,
        200,
        { value: { text: 'rust �' }, raw: '{"text":"rust �"}' },
      ],
      ['global', '"UTF-16LE"', utf16, 200, { value: source, raw }],
      ['global', 'utf-16le', utf16bom, 200, { value: source, raw: `\uFEFF${raw}` }],
      ['global', 'utf-16be', utf16be, 403],
      ['global', 'utf-32le', utf32, 403],
      ['global', 'utf8', utf8, 415],
      ['global', 'iso-8859-1', utf8, 415],
      ['factory', 'utf-16be', utf16be, 200, { value: source }],
      ['factory', 'utf-16', utf16bom, 200, { value: source }],
      ['factory', 'utf-32le', utf32, 200, { value: source }],
      ['factory', 'utf-other', utf8, 415],
    ]) {
      const contentType = `application/json; charset=${charset}`
      const response = await fetch(`http://127.0.0.1:${server.address().port}/${route}`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: bytes,
        signal: AbortSignal.timeout(4000),
      })
      assert.equal(response.status, status, `${route} ${charset}`)
      if (status === 200) assert.deepEqual(await response.json(), value)
      cases.push({
        factory: route === 'factory',
        contentType,
        input: bytes.toString('base64'),
        status,
        value: value ?? null,
      })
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
  process.stderr.write(`Published Express JSON charset verification failed (${error.name})\n`)
  process.exitCode = 1
}
