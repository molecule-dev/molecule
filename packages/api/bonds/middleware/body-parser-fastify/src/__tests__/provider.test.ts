import { PassThrough, Readable } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import {
  getParsedUploads,
  type StoredUpload,
  type UploadStorage,
} from '@molecule/api-middleware-body-parser'

import {
  acceptsType,
  formatByteLimit,
  jsonParserFactory,
  provider,
  rawParserFactory,
  uploadParserFactory,
} from '../index.js'

interface MockResponse {
  statusCode: number
  body: unknown
  headersSent: boolean
  status(code: number): MockResponse
  send(payload: unknown): void
  json(payload: unknown): void
  once(event: string, listener: () => void): void
  finish(): void
}

function createMockResponse(): MockResponse {
  const listeners: Array<() => void> = []
  const res: MockResponse = {
    statusCode: 200,
    body: undefined,
    headersSent: false,
    status(code: number) {
      res.statusCode = code
      return res
    },
    send(payload: unknown) {
      res.body = payload
      res.headersSent = true
    },
    json(payload: unknown) {
      res.body = payload
      res.headersSent = true
    },
    once(event: string, listener: () => void) {
      if (event === 'finish') listeners.push(listener)
    },
    finish() {
      for (const listener of listeners.splice(0)) listener()
    },
  }
  return res
}

function makeRequest(content: string | Buffer, headers: Record<string, string>) {
  const raw = Readable.from([Buffer.isBuffer(content) ? content : Buffer.from(content)])
  return {
    headers: Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    ),
    raw,
    body: undefined as unknown,
    rawBody: undefined as string | undefined,
  }
}

async function runMiddleware(
  mw: (req: unknown, res: unknown, next: (err?: unknown) => void) => void | Promise<void>,
  req: unknown,
  res: MockResponse,
): Promise<unknown> {
  return new Promise((resolve) => {
    let settled = false
    const done = (err?: unknown): void => {
      if (settled) return
      settled = true
      resolve(err)
    }
    const origSend = res.send.bind(res)
    const origJson = res.json.bind(res)
    res.send = (payload: unknown) => {
      origSend(payload)
      done()
    }
    res.json = (payload: unknown) => {
      origJson(payload)
      done()
    }
    const result = mw(req, res, (err?: unknown) => done(err))
    if (result && typeof (result as Promise<void>).catch === 'function') {
      ;(result as Promise<void>).catch((err: unknown) => done(err))
    }
  })
}

describe('@molecule/api-middleware-body-parser-fastify', () => {
  it('parses JSON bodies and records rawBody', async () => {
    const payload = '{"name":"Ada","count":3}'
    const req = makeRequest(payload, { 'content-type': 'application/json; charset=utf-8' })
    const res = createMockResponse()
    const err = await runMiddleware(provider, req, res)
    expect(err).toBeUndefined()
    expect(req.body).toEqual({ name: 'Ada', count: 3 })
    expect(req.rawBody).toBe(payload)
  })

  it('rejects malformed JSON with a tagged 400 error', async () => {
    const req = makeRequest('{"broken":', { 'content-type': 'application/json' })
    const res = createMockResponse()
    const err = (await runMiddleware(provider, req, res)) as {
      statusCode?: number
      errorKey?: string
    }
    expect(err).toBeInstanceOf(Error)
    expect(err.statusCode).toBe(400)
    expect(err.errorKey).toBe('middleware.error.badRequest')
  })

  it('rejects non-object JSON in strict mode and allows primitives when strict is false', async () => {
    const strictReq = makeRequest('"hello"', { 'content-type': 'application/json' })
    const strictErr = (await runMiddleware(
      jsonParserFactory({ strict: true }),
      strictReq,
      createMockResponse(),
    )) as { statusCode?: number }
    expect(strictErr.statusCode).toBe(400)

    const looseReq = makeRequest('"hello"', { 'content-type': 'application/json' })
    const looseErr = await runMiddleware(
      jsonParserFactory({ strict: false }),
      looseReq,
      createMockResponse(),
    )
    expect(looseErr).toBeUndefined()
    expect(looseReq.body).toBe('hello')
  })

  it('enforces byte limits via content-length and streamed chunk totals', async () => {
    const parser = jsonParserFactory({ limit: '16b' })
    const headerReq = makeRequest('{"a":"12345678901234567890"}', {
      'content-type': 'application/json',
      'content-length': '64',
    })
    const headerErr = (await runMiddleware(parser, headerReq, createMockResponse())) as {
      statusCode?: number
      errorKey?: string
    }
    expect(headerErr.statusCode).toBe(413)
    expect(headerErr.errorKey).toBe('middleware.error.payloadTooLarge')

    const streamReq = makeRequest('{"a":"12345678901234567890"}', {
      'content-type': 'application/json',
    })
    const streamErr = (await runMiddleware(parser, streamReq, createMockResponse())) as {
      statusCode?: number
    }
    expect(streamErr.statusCode).toBe(413)
  })

  it('parses URL-encoded forms with JSON field decoding and field count limits', async () => {
    const req = makeRequest('title=Hello&count=42&tags=%5B%22a%22%2C%22b%22%5D', {
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    })
    const res = createMockResponse()
    const err = await runMiddleware(provider, req, res)
    expect(err).toBeUndefined()
    expect(req.body).toEqual({ title: 'Hello', count: 42, tags: ['a', 'b'] })

    const tooMany = Array.from({ length: 101 }, (_, i) => `f${i}=1`).join('&')
    const overflowReq = makeRequest(tooMany, {
      'content-type': 'application/x-www-form-urlencoded',
    })
    const overflowRes = createMockResponse()
    await runMiddleware(provider, overflowReq, overflowRes)
    expect(overflowRes.statusCode).toBe(413)
  })

  it('leaves multipart streams unread so route upload parsers can stream them', async () => {
    const raw = new PassThrough()
    const req = {
      headers: { 'content-type': 'multipart/form-data; boundary=---abc' },
      raw,
      body: undefined as unknown,
    }
    const res = createMockResponse()
    const err = await runMiddleware(provider, req, res)
    expect(err).toBeUndefined()
    expect(req.body).toEqual({})
    expect(raw.readableEnded).toBe(false)
  })

  it('supports raw Buffer parsing with rawParserFactory', async () => {
    const parser = rawParserFactory({ type: 'application/vnd.webhook+json', limit: '1kb' })
    const req = makeRequest('{"event":"invoice.paid"}', {
      'content-type': 'application/vnd.webhook+json',
    })
    const res = createMockResponse()
    const err = await runMiddleware(parser, req, res)
    expect(err).toBeUndefined()
    expect(Buffer.isBuffer(req.body)).toBe(true)
    expect(req.rawBody).toBe('{"event":"invoice.paid"}')
  })

  it('streams multipart uploads via uploadParserFactory and discards files on 4xx/5xx responses', async () => {
    expect(formatByteLimit(512)).toBe('512 B')
    expect(formatByteLimit(2048)).toBe('2 KB')
    expect(formatByteLimit(5 * 1024 * 1024)).toBe('5 MB')
    expect(acceptsType(['image/*'], 'image/png')).toBe(true)
    expect(acceptsType(['image/*'], 'application/pdf')).toBe(false)

    const deleted: string[] = []
    const storedData = new Map<string, Buffer>()
    const storage: UploadStorage<StoredUpload> = {
      upload: vi.fn((_field, stream, _info, _onError) => {
        const id = `file-${storedData.size + 1}`
        const chunks: Buffer[] = []
        const uploadPromise = new Promise<void>((resolve, reject) => {
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.on('end', () => {
            storedData.set(id, Buffer.concat(chunks))
            resolve()
          })
          stream.on('error', reject)
        })
        return { id, uploadPromise }
      }),
      abortUpload: vi.fn(),
      deleteFile: vi.fn(async (id: string) => {
        deleted.push(id)
      }),
    }

    const boundary = '----FastifyUploadBoundary'
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="caption"',
      '',
      'Avatar photo',
      `--${boundary}`,
      'Content-Disposition: form-data; name="avatar"; filename="pic.png"',
      'Content-Type: image/png',
      '',
      'PNGDATA123',
      `--${boundary}--`,
      '',
    ].join('\r\n')

    const req = makeRequest(multipartBody, {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    })
    const res = createMockResponse()
    const mw = uploadParserFactory({
      field: 'avatar',
      types: ['image/*'],
      maxFileBytes: 1024,
      storage: () => storage,
    })

    const err = await runMiddleware(mw, req, res)
    expect(err).toBeUndefined()
    expect(req.body).toEqual({ caption: 'Avatar photo' })
    const uploads = getParsedUploads(req, 'avatar')
    expect(uploads).toHaveLength(1)
    expect(storedData.get(uploads[0].id)?.toString('utf8')).toBe('PNGDATA123')

    // Simulate a downstream 400 response -> parser discards the stored file
    res.status(400)
    res.finish()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(deleted).toEqual([uploads[0].id])
  })

  it('supports RegExp upload field matchers and acceptUrlencoded fallback', async () => {
    const storedData = new Map<string, Buffer>()
    const storage: UploadStorage<StoredUpload> = {
      upload: vi.fn((_field, stream) => {
        const id = `att-${storedData.size + 1}`
        const chunks: Buffer[] = []
        const uploadPromise = new Promise<void>((resolve, reject) => {
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.on('end', () => {
            storedData.set(id, Buffer.concat(chunks))
            resolve()
          })
          stream.on('error', reject)
        })
        return { id, uploadPromise }
      }),
      abortUpload: vi.fn(),
      deleteFile: vi.fn(async () => undefined),
    }

    const mw = uploadParserFactory({
      field: /^attachment-\d+$/,
      maxFiles: 5,
      required: false,
      acceptUrlencoded: true,
      storage: () => storage,
    })

    const boundary = '----FastifyDynamicBoundary'
    const mpBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="From"',
      '',
      'alice@example.com',
      `--${boundary}`,
      'Content-Disposition: form-data; name="attachment-1"; filename="a.txt"',
      'Content-Type: text/plain',
      '',
      'one',
      `--${boundary}`,
      'Content-Disposition: form-data; name="attachment-2"; filename="b.txt"',
      'Content-Type: text/plain',
      '',
      'two',
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const mpReq = makeRequest(mpBody, {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    })
    const mpRes = createMockResponse()
    expect(await runMiddleware(mw, mpReq, mpRes)).toBeUndefined()
    expect(mpReq.body).toEqual({ From: 'alice@example.com' })
    expect(getParsedUploads(mpReq, /^attachment-\d+$/)).toHaveLength(2)

    const urlReq = makeRequest('From=bob%40example.com&Subject=Plain', {
      'content-type': 'application/x-www-form-urlencoded',
    })
    const urlRes = createMockResponse()
    expect(await runMiddleware(mw, urlReq, urlRes)).toBeUndefined()
    expect(urlReq.body).toEqual({ From: 'bob@example.com', Subject: 'Plain' })
    expect(getParsedUploads(urlReq)).toEqual([])
  })
})
