/**
 * The bond against Node's real `fetch` and a local stand-in for Cloud Storage and Google's token
 * endpoint on 127.0.0.1 (nothing leaves the machine). The mocked-fetch suite proves what the bond
 * sends; this one proves Node's `fetch` really streams that body (`duplex: 'half'`, chunked), that
 * the multipart framing parses, and that a request cut off midway stores nothing.
 *
 * @module
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import type { FileInfo } from '@molecule/api-uploads'
import { UploadAbortedError, UploadRefusedError } from '@molecule/api-uploads'

import { createProvider, type GcsUploadProvider } from '../provider.js'
import { CLIENT_EMAIL, decodeJwt, keys, parseMultipart, readAll } from './helpers.js'

const mockLogger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const info: FileInfo = { filename: 'dump.bin', encoding: '7bit', mimeType: 'application/gzip' }

/** One stored object. */
interface StoredObject {
  metadata: Record<string, unknown>
  data: Buffer
}

/** The local Cloud Storage: what it holds, what it saw, and how to stop it. */
interface StandIn {
  url: string
  /** Objects by name, in the one bucket it serves (`stand-in-bucket`). */
  objects: Map<string, StoredObject>
  /** What it did, in order (`token`, `stored <name>`, `upload cut off`, …). */
  events: string[]
  close(): Promise<void>
}

const TOKEN = 'stand-in-token'
const BUCKET = 'stand-in-bucket'

/**
 * Reads a request's body.
 * @param req - The request.
 * @returns The body bytes.
 */
async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk)
  return Buffer.concat(chunks)
}

/**
 * Sends a JSON answer.
 * @param res - The response.
 * @param status - The HTTP status.
 * @param body - The value to send.
 */
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

/**
 * Answers one request the way Cloud Storage's JSON API and Google's token endpoint do, for the
 * calls the bond makes.
 * @param state - What the stand-in holds and records.
 * @param req - The request.
 * @param res - The response.
 */
async function handle(
  state: Pick<StandIn, 'objects' | 'events'>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://stand-in')
  if (req.method === 'POST' && url.pathname === '/token') {
    const form = new URLSearchParams((await bodyOf(req)).toString())
    const jwt = decodeJwt(form.get('assertion') ?? '')
    if (!jwt.valid || jwt.claims.iss !== CLIENT_EMAIL) {
      json(res, 400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' })
      return
    }
    state.events.push('token')
    json(res, 200, { access_token: TOKEN, expires_in: 3600, token_type: 'Bearer' })
    return
  }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    json(res, 401, {
      error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] },
    })
    return
  }
  const missingBucket = {
    error: {
      code: 404,
      message: 'The specified bucket does not exist.',
      errors: [{ reason: 'notFound' }],
    },
  }
  const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname)
  if (req.method === 'POST' && upload) {
    let payload: Buffer
    try {
      payload = await bodyOf(req)
    } catch (_error) {
      // The client cut the request off: an incomplete upload is never finalized.
      state.events.push('upload cut off')
      return
    }
    if (upload[1] !== BUCKET) {
      json(res, 404, missingBucket)
      return
    }
    const [metadataPart, media] = parseMultipart(payload, req.headers['content-type'] ?? '')
    const metadata = JSON.parse(metadataPart.body.toString('utf8')) as Record<string, unknown>
    const name = String(metadata.name)
    if (url.searchParams.get('ifGenerationMatch') === '0' && state.objects.has(name)) {
      json(res, 412, {
        error: { code: 412, message: 'conditionNotMet', errors: [{ reason: 'conditionNotMet' }] },
      })
      return
    }
    state.objects.set(name, { metadata, data: media.body })
    state.events.push(`stored ${name}`)
    json(res, 200, { ...metadata, size: String(media.body.length), generation: '1' })
    return
  }
  const object = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname)
  const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname)
  const bucket = (object ?? list)?.[1]
  if (bucket !== undefined && bucket !== BUCKET) {
    json(res, 404, missingBucket)
    return
  }
  if (object) {
    const name = decodeURIComponent(object[2])
    const stored = state.objects.get(name)
    if (!stored) {
      json(res, 404, {
        error: {
          code: 404,
          message: `No such object: ${BUCKET}/${name}`,
          errors: [{ reason: 'notFound' }],
        },
      })
      return
    }
    if (req.method === 'DELETE') {
      state.objects.delete(name)
      state.events.push(`deleted ${name}`)
      res.writeHead(204).end()
      return
    }
    if (url.searchParams.get('alt') === 'media') {
      res.writeHead(200, { 'content-type': String(stored.metadata.contentType) }).end(stored.data)
      return
    }
    json(res, 200, { ...stored.metadata, size: String(stored.data.length), generation: '1' })
    return
  }
  if (list && req.method === 'GET') {
    const prefix = url.searchParams.get('prefix') ?? ''
    const items = [...state.objects.entries()]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, stored]) => ({ name, size: String(stored.data.length) }))
    json(res, 200, { kind: 'storage#objects', ...(items.length > 0 ? { items } : {}) })
    return
  }
  json(res, 400, { error: { code: 400, message: `unexpected ${req.method} ${url.pathname}` } })
}

/**
 * Starts the stand-in on a free loopback port.
 * @returns The running stand-in.
 */
async function standIn(): Promise<StandIn> {
  const objects = new Map<string, StoredObject>()
  const events: string[] = []
  const server = createServer((req, res) => {
    void handle({ objects, events }, req, res).catch((error: unknown) => {
      events.push(`handler error ${String(error)}`)
      if (!res.headersSent) res.writeHead(500).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    objects,
    events,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

describe('against a local Cloud Storage stand-in, with the real fetch', () => {
  let stand: StandIn
  let gcs: GcsUploadProvider

  beforeEach(async () => {
    bond('logger', mockLogger)
    stand = await standIn()
    gcs = createProvider({
      bucket: BUCKET,
      baseUrl: stand.url,
      credentials: {
        clientEmail: CLIENT_EMAIL,
        privateKey: keys.privateKey,
        tokenUri: `${stand.url}/token`,
      },
      keyPrefix: 'dumps/',
    })
  })

  afterEach(async () => {
    await stand.close()
    unbond('logger')
  })

  it('uploads a streamed file, reads it back, lists it, and deletes it', async () => {
    const source = new PassThrough()
    const chunk = Buffer.alloc(64 * 1024)
    for (let i = 0; i < chunk.length; i += 1) chunk[i] = i % 251
    const onError = vi.fn()

    const file = gcs.upload('dump', source, info, onError)
    for (let i = 0; i < 8; i += 1) source.write(chunk)
    source.end()
    await file.uploadPromise

    const expected = Buffer.concat(Array.from({ length: 8 }, () => chunk))
    expect(onError).not.toHaveBeenCalled()
    expect(file.uploaded).toBe(true)
    expect(file.size).toBe(expected.length)
    const stored = stand.objects.get(file.id)
    expect(stored?.data.equals(expected)).toBe(true)
    expect(stored?.metadata).toEqual({
      name: file.id,
      contentType: 'application/gzip',
      contentDisposition: 'attachment',
    })

    const stream = await gcs.getFile(file.id)
    expect((await readAll(stream as NodeJS.ReadableStream)).equals(expected)).toBe(true)
    expect(await gcs.headFile(file.id)).toMatchObject({ bytes: expected.length, generation: '1' })
    expect((await gcs.listFiles()).files.map(({ id }) => id)).toEqual([file.id])
    await gcs.ping?.()

    await gcs.deleteFile(file.id)
    expect(stand.objects.size).toBe(0)
    expect(await gcs.getFile(file.id)).toBeNull()
    expect(await gcs.headFile(file.id)).toBeNull()
    await expect(gcs.deleteFile(file.id)).resolves.toBeUndefined()
    // One token exchange served every request.
    expect(stand.events.filter((event) => event === 'token')).toHaveLength(1)
  })

  it('stores an empty file', async () => {
    const source = new PassThrough()
    const file = gcs.upload('dump', source, info, vi.fn())
    source.end()
    await file.uploadPromise

    expect(stand.objects.get(file.id)?.data.length).toBe(0)
  })

  it('stores nothing when an upload is aborted midway', async () => {
    const source = new PassThrough()
    const onError = vi.fn()

    const file = gcs.upload('dump', source, info, onError)
    const outcome = file.uploadPromise?.catch((thrown: unknown) => thrown)
    source.write(Buffer.alloc(32 * 1024, 1))
    await vi.waitFor(() => expect(stand.events).toContain('token'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    await gcs.abortUpload(file)

    expect(await outcome).toBeInstanceOf(UploadAbortedError)
    expect(onError).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(stand.events).toContain('upload cut off'))
    expect(stand.objects.size).toBe(0)
  })

  it('stores nothing when the parser reports the size limit', async () => {
    const source = new PassThrough()
    const onError = vi.fn()

    const file = gcs.upload('dump', source, info, onError)
    const outcome = file.uploadPromise?.catch((thrown: unknown) => thrown)
    source.write(Buffer.alloc(16 * 1024, 2))
    await vi.waitFor(() => expect(stand.events).toContain('token'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    source.emit('limit')
    source.end()

    expect(await outcome).toBeInstanceOf(UploadRefusedError)
    expect(onError).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(stand.events).toContain('upload cut off'))
    expect(stand.objects.size).toBe(0)
  })

  it('tells a missing bucket from a missing object', async () => {
    const other = createProvider({
      bucket: 'no-such-bucket',
      baseUrl: stand.url,
      credentials: {
        clientEmail: CLIENT_EMAIL,
        privateKey: keys.privateKey,
        tokenUri: `${stand.url}/token`,
      },
    })

    await expect(other.getFile('abcdef01-2345-4567-89ab-cdef01234567')).rejects.toMatchObject({
      code: 'bucketNotFound',
    })
    expect(await gcs.getFile('dumps/abcdef01-2345-4567-89ab-cdef01234567')).toBeNull()
  })
})
