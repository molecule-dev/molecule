import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib'

async function casesFromProvider() {
  const published = pathToFileURL(process.argv[2])
  const express = createRequire(published)('express')
  const { provider } = await import(published)
  const app = express()
  app.post('/rust-body', provider, (req, res) => {
    res.json({ value: req.body, raw: req.rawBody })
  })
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).end())
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/rust-body`
    const body = { text: 'rust snow 雪', present: true }
    const raw = JSON.stringify(body)
    const gzip = gzipSync(raw)
    const cases = []
    for (const [coding, bytes, status] of [
      ['GZIP', gzip, 200],
      ['deflate', deflateSync(raw), 200],
      ['br', brotliCompressSync(raw), 200],
      ['zstd', zstdCompressSync(raw), 200],
      ['gzip', gzip.subarray(0, gzip.length - 4), 400],
      ['zstd', gzip, 400],
      ['unknown', gzip, 415],
      ['gzip, identity', gzip, 415],
      ['gzip', gzipSync(JSON.stringify({ text: 'r'.repeat(2 * 1024 * 1024) })), 413],
    ]) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': coding },
        body: bytes,
        signal: AbortSignal.timeout(4000),
      })
      assert.equal(response.status, status, coding)
      const value = status === 200 ? await response.json() : null
      if (value) assert.deepEqual(value, { value: body, raw })
      cases.push({ coding, input: bytes.toString('base64'), status, value })
    }
    return cases
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

try {
  process.stdout.write(JSON.stringify(await casesFromProvider()))
} catch {
  process.stderr.write('Published Express compressed-body verification failed\n')
  process.exitCode = 1
}
