/**
 * The Cloud Storage upload provider against a mocked `fetch`: the exact requests it sends, how it
 * reads Google's answers, and how it fails.
 *
 * @module
 */

import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import type { FileInfo } from '@molecule/api-uploads'
import { UploadAbortedError, UploadRefusedError } from '@molecule/api-uploads'

import { configFromEnv, createProvider, type GcsUploadProvider, provider } from '../provider.js'
import { createV4SignedUrl } from '../signing.js'
import { GcsApiError } from '../transport.js'
import type { GcsUploadsConfig } from '../types.js'
import {
  ACCESS_TOKEN,
  CLIENT_EMAIL,
  FILE_ID,
  gcsErrorResponse,
  headerOf,
  jsonResponse,
  keys,
  parseMultipart,
  readAll,
  receive,
  serviceAccountJson,
  TOKEN_URI,
  tokenResponse,
  verifiesHex,
} from './helpers.js'

const { mockTrackBondFailure } = vi.hoisted(() => ({ mockTrackBondFailure: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

const mockFetch = vi.fn<typeof fetch>()
const mockLogger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }

const BASE = 'https://storage.googleapis.com'
const OBJECT_URL = `${BASE}/storage/v1/b/test-bucket/o/${FILE_ID}`
const UPLOAD_URL = `${BASE}/upload/storage/v1/b/test-bucket/o?uploadType=multipart&ifGenerationMatch=0`
const CHECK_URL = `${BASE}/storage/v1/b/test-bucket/o?delimiter=%2F&maxResults=1&fields=kind`
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const credentials = { clientEmail: CLIENT_EMAIL, privateKey: keys.privateKey }
const info: FileInfo = { filename: 'photo.png', encoding: '7bit', mimeType: 'image/png' }

/** The env vars this bond reads, cleared before every test. */
const GCS_ENV = [
  'GCS_BUCKET',
  'GCS_SERVICE_ACCOUNT_JSON',
  'GCS_PROJECT_ID',
  'GCS_CLIENT_EMAIL',
  'GCS_PRIVATE_KEY',
  'GCS_BASE_URL',
]

/** A request `fetch` received, besides the token exchange. */
interface Seen {
  url: string
  init: RequestInit | undefined
}

/**
 * Answers the token exchange itself and every other request with `handler`.
 * @param handler - Answers one Cloud Storage request.
 * @returns The Cloud Storage requests seen, in order.
 */
function serve(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): Seen[] {
  const seen: Seen[] = []
  mockFetch.mockImplementation(async (input, init) => {
    const url = String(input)
    if (url === TOKEN_URI) return tokenResponse()
    seen.push({ url, init })
    return handler(url, init)
  })
  return seen
}

/** The token exchanges `fetch` received. */
const tokenCalls = (): number => mockFetch.mock.calls.filter(([url]) => url === TOKEN_URI).length

/** A store with explicit credentials, so no env is involved. */
const store = (extra: Partial<GcsUploadsConfig> = {}): GcsUploadProvider =>
  createProvider({ bucket: 'test-bucket', credentials, ...extra })

/** The `trackBondFailure` calls for one operation. */
const tracked = (operation: string): unknown[] =>
  mockTrackBondFailure.mock.calls
    .map(([args]) => args as { operation: string })
    .filter((args) => args.operation === operation)

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  for (const name of GCS_ENV) vi.stubEnv(name, '')
  bond('logger', mockLogger)
})

afterEach(async () => {
  await provider.close?.()
  unbond('logger')
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('upload', () => {
  it('streams the file in one multipart request with attachment metadata', async () => {
    const seen = serve((_url, init) =>
      receive(init, () => jsonResponse({ name: 'x', size: '11', generation: '1' })),
    )
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload('avatar', source, info, onError)
    source.write('hello ')
    source.end('world')
    await file.uploadPromise

    expect(file.id).toMatch(UUID_PATTERN)
    expect(file).toMatchObject({
      fieldname: 'avatar',
      filename: 'photo.png',
      encoding: '7bit',
      mimetype: 'image/png',
      size: 11,
      uploaded: true,
      location: `${BASE}/test-bucket/${file.id}`,
    })
    expect(file.uploadPromise).toBeUndefined()
    expect(file.abort).toBeUndefined()
    expect(file.stream).toBeUndefined()
    expect(onError).not.toHaveBeenCalled()

    expect(seen).toHaveLength(1)
    const { url, init } = seen[0]
    expect(url).toBe(UPLOAD_URL)
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init !== undefined && 'duplex' in init ? init.duplex : undefined).toBe('half')
    expect(headerOf(init, 'authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
    const contentType = headerOf(init, 'content-type') ?? ''
    expect(contentType).toMatch(/^multipart\/related; boundary=molecule-gcs-[0-9a-f-]{36}$/)
  })

  it('sends the metadata part, then the bytes as the media part', async () => {
    let parts: ReturnType<typeof parseMultipart> = []
    serve((_url, init) =>
      receive(init, (payload) => {
        parts = parseMultipart(payload, headerOf(init, 'content-type') ?? '')
        return jsonResponse({})
      }),
    )
    const source = new PassThrough()
    const bytes = Buffer.from([0, 1, 2, 13, 10, 255, 254, 45, 45])

    const file = store({ storageClass: 'NEARLINE' }).upload('f', source, info, vi.fn())
    source.end(bytes)
    await file.uploadPromise

    expect(parts).toHaveLength(2)
    expect(parts[0].headers['content-type']).toBe('application/json; charset=UTF-8')
    expect(JSON.parse(parts[0].body.toString('utf8'))).toEqual({
      name: file.id,
      contentType: 'image/png',
      contentDisposition: 'attachment',
      storageClass: 'NEARLINE',
    })
    expect(parts[1].headers['content-type']).toBe('image/png')
    expect(parts[1].body.equals(bytes)).toBe(true)
  })

  it('names the object under keyPrefix and bills userProject', async () => {
    let metadata: Record<string, unknown> = {}
    const seen = serve((_url, init) =>
      receive(init, (payload) => {
        const [first] = parseMultipart(payload, headerOf(init, 'content-type') ?? '')
        metadata = JSON.parse(first.body.toString('utf8')) as Record<string, unknown>
        return jsonResponse({})
      }),
    )
    const source = new PassThrough()

    const file = store({ keyPrefix: 'backups/', userProject: 'billing-project' }).upload(
      'f',
      source,
      info,
      vi.fn(),
    )
    source.end('x')
    await file.uploadPromise

    expect(file.id).toMatch(/^backups\/[0-9a-f-]{36}$/)
    expect(metadata.name).toBe(file.id)
    expect(seen[0].url).toBe(`${UPLOAD_URL}&userProject=billing-project`)
    expect(file.location).toBe(`${BASE}/test-bucket/backups/${file.id.slice(8)}`)
  })

  it('stores an unsafe declared type as application/octet-stream', async () => {
    let parts: ReturnType<typeof parseMultipart> = []
    serve((_url, init) =>
      receive(init, (payload) => {
        parts = parseMultipart(payload, headerOf(init, 'content-type') ?? '')
        return jsonResponse({})
      }),
    )
    const source = new PassThrough()

    const file = store().upload(
      'f',
      source,
      { ...info, mimeType: 'text/plain\r\nX-Injected: 1' },
      vi.fn(),
    )
    source.end('x')
    await file.uploadPromise

    expect(JSON.parse(parts[0].body.toString('utf8')).contentType).toBe('application/octet-stream')
    expect(parts[1].headers).toEqual({ 'content-type': 'application/octet-stream' })
  })

  it('refuses a type a browser runs with a 415 UploadRefusedError and drains the stream', async () => {
    serve(() => jsonResponse({}))
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload(
      'f',
      source,
      { ...info, mimeType: 'Text/HTML; charset=utf-8' },
      onError,
    )

    expect(onError).toHaveBeenCalledTimes(1)
    const refusal = onError.mock.calls[0][0] as UploadRefusedError
    expect(refusal).toBeInstanceOf(UploadRefusedError)
    expect(refusal.status).toBe(415)
    expect(refusal.errorKey).toBe('uploads.error.fileTypeBlocked')
    expect(file).toMatchObject({ uploaded: false, size: 0 })
    expect(file.uploadPromise).toBeUndefined()
    expect(source.readableFlowing).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('stores a browser-run type when the route allows it', async () => {
    serve((_url, init) => receive(init, () => jsonResponse({})))
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload(
      'f',
      source,
      { ...info, mimeType: 'text/html', allowActiveTypes: true },
      onError,
    )
    source.end('<p>hi</p>')
    await file.uploadPromise

    expect(file.uploaded).toBe(true)
    expect(onError).not.toHaveBeenCalled()
  })

  it('fails fast, before any request, when the bucket is not set', () => {
    const onError = vi.fn()
    const source = new PassThrough()

    const file = createProvider({ bucket: '', credentials }).upload('f', source, info, onError)

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(/pass `bucket` to createProvider/),
      }),
    )
    expect(file.uploaded).toBe(false)
    expect(source.readableFlowing).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(tracked('upload')).toHaveLength(1)
  })

  it('fails fast with configNotConfiguredError when no credentials are configured', () => {
    const onError = vi.fn()

    createProvider({ bucket: 'test-bucket' }).upload('f', new PassThrough(), info, onError)

    const error = onError.mock.calls[0][0] as Error & { statusCode?: number; errorKey?: string }
    expect(error.message).toMatch(/^GCS_SERVICE_ACCOUNT_JSON is not set/)
    expect(error.statusCode).toBe(503)
    expect(error.errorKey).toBe('config.notConfigured')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reports a vendor error as GcsApiError through onError, uploadPromise and telemetry', async () => {
    serve((_url, init) =>
      receive(init, () =>
        gcsErrorResponse(403, 'uploads@x does not have storage.objects.create access', 'forbidden'),
      ),
    )
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload('f', source, info, onError)
    source.end('x')
    const error = await file.uploadPromise?.catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(GcsApiError)
    expect(error).toMatchObject({ status: 403, code: 'forbidden' })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(error)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'uploads-gcs',
      operation: 'upload',
      error,
      detail: 'status 403',
    })
    expect(file.uploaded).toBe(false)
  })

  it('reports a network failure through onError and telemetry', async () => {
    const failure = new TypeError('fetch failed')
    serve(() => Promise.reject(failure))
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload('f', source, info, onError)
    source.end('x')

    await expect(file.uploadPromise).rejects.toBe(failure)
    expect(onError).toHaveBeenCalledWith(failure)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'uploads-gcs',
      operation: 'upload',
      error: failure,
    })
  })

  it('reports a refused token exchange as the upload failure', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, 400))
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload('f', source, info, onError)
    source.end('x')

    await expect(file.uploadPromise).rejects.toMatchObject({ status: 400, code: 'invalid_grant' })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(tracked('upload')).toHaveLength(1)
  })

  it('drops the cached token after a 401', async () => {
    serve((_url, init) =>
      receive(init, () => gcsErrorResponse(401, 'Invalid Credentials', 'authError')),
    )
    const gcs = store()

    const first = gcs.upload('f', new PassThrough().end('x'), info, vi.fn())
    await expect(first.uploadPromise).rejects.toMatchObject({ status: 401 })
    const second = gcs.upload('f', new PassThrough().end('x'), info, vi.fn())
    await expect(second.uploadPromise).rejects.toMatchObject({ status: 401 })

    expect(tokenCalls()).toBe(2)
  })

  it('passes a source stream error to onError once, without blaming Google', async () => {
    serve((_url, init) => receive(init, () => jsonResponse({})))
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload('f', source, info, onError)
    source.write('partial')
    const broken = new Error('client went away')
    source.destroy(broken)

    await expect(file.uploadPromise).rejects.toBe(broken)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(broken)
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
    expect(file.uploaded).toBe(false)
  })

  it("stops the request on busboy's limit event, so a truncated file is never stored", async () => {
    let signal: AbortSignal | undefined
    let stored = false
    serve((_url, init) => {
      signal = init?.signal ?? undefined
      return receive(init, () => {
        stored = true
        return jsonResponse({})
      })
    })
    const onError = vi.fn()
    const source = new PassThrough()

    const file = store().upload('f', source, info, onError)
    source.write('first part of a big file')
    await vi.waitFor(() => expect(signal).toBeDefined())
    source.emit('limit')
    source.end()

    const error = await file.uploadPromise?.catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(UploadRefusedError)
    expect(error).toMatchObject({ status: 413, errorKey: 'uploads.error.streamLimitReached' })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(error)
    expect(signal?.aborted).toBe(true)
    expect(stored).toBe(false)
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })
})

describe('abortUpload', () => {
  it('rejects uploadPromise with UploadAbortedError, never calls onError, and cuts the request off', async () => {
    let signal: AbortSignal | undefined
    const seen = serve((_url, init) => {
      signal = init?.signal ?? undefined
      return receive(init, () => jsonResponse({}))
    })
    const onError = vi.fn()
    const source = new PassThrough()
    const gcs = store()

    const file = gcs.upload('f', source, info, onError)
    const outcome = file.uploadPromise?.catch((thrown: unknown) => thrown)
    source.write('some bytes')
    await vi.waitFor(() => expect(signal).toBeDefined())
    await gcs.abortUpload(file)

    expect(await outcome).toBeInstanceOf(UploadAbortedError)
    expect(onError).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(true)
    expect(file.abort).toBeUndefined()
    expect(file.uploadPromise).toBeUndefined()
    expect(file.stream).toBeUndefined()
    // The body never completed, so nothing was finalized and nothing needs deleting.
    expect(seen.map(({ init }) => init?.method)).toEqual(['POST'])
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('deletes the object when the whole body was sent before the abort arrived', async () => {
    let bodyDone = false
    const seen = serve((url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      // Read the whole body, then hold the answer until the request is aborted.
      return receive(init, () => {
        bodyDone = true
        return new Promise<Response>(() => undefined)
      })
    })
    const onError = vi.fn()
    const source = new PassThrough()
    const gcs = store()

    const file = gcs.upload('f', source, info, onError)
    source.end('complete file')
    await vi.waitFor(() => expect(bodyDone).toBe(true))
    await gcs.abortUpload(file)

    expect(seen.map(({ init }) => init?.method)).toEqual(['POST', 'DELETE'])
    expect(seen[1].url).toBe(`${BASE}/storage/v1/b/test-bucket/o/${file.id}`)
    expect(onError).not.toHaveBeenCalled()
  })

  it('deletes an object that finished writing while the abort was on its way', async () => {
    let finishAnswer: (() => void) | undefined
    const seen = serve((_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      // Google answers 200 at once; the answer's body arrives only when the test says so.
      return receive(
        init,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                finishAnswer = () => {
                  controller.enqueue(new TextEncoder().encode(JSON.stringify({ name: 'x' })))
                  controller.close()
                }
              },
            }),
            { status: 200 },
          ),
      )
    })
    const source = new PassThrough()
    const gcs = store()

    const file = gcs.upload('f', source, info, vi.fn())
    const outcome = file.uploadPromise?.catch((thrown: unknown) => thrown)
    source.end('complete file')
    await vi.waitFor(() => expect(finishAnswer).toBeDefined())
    // The object exists now; the abort lands before the bond has read the answer.
    const aborting = gcs.abortUpload(file)
    finishAnswer?.()
    await aborting

    expect(await outcome).toBeInstanceOf(UploadAbortedError)
    expect(file.uploaded).toBe(false)
    expect(seen.map(({ init }) => init?.method)).toEqual(['POST', 'DELETE'])
    expect(seen[1].url).toBe(`${BASE}/storage/v1/b/test-bucket/o/${file.id}`)
  })

  it('is a no-op for a file whose upload already finished', async () => {
    serve((_url, init) => receive(init, () => jsonResponse({})))
    const source = new PassThrough()
    const gcs = store()

    const file = gcs.upload('f', source, info, vi.fn())
    source.end('x')
    await file.uploadPromise
    await gcs.abortUpload(file)

    expect(file.uploaded).toBe(true)
    expect(mockFetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'POST'])
  })

  it('logs, without throwing, when cleaning up after an abort fails', async () => {
    let bodyDone = false
    serve((_url, init) => {
      if (init?.method === 'DELETE') return gcsErrorResponse(500, 'backend error', 'backendError')
      return receive(init, () => {
        bodyDone = true
        return new Promise<Response>(() => undefined)
      })
    })
    const source = new PassThrough()
    const gcs = store()

    const file = gcs.upload('f', source, info, vi.fn())
    source.end('complete file')
    await vi.waitFor(() => expect(bodyDone).toBe(true))
    await expect(gcs.abortUpload(file)).resolves.toBeUndefined()

    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('Error deleting an aborted Cloud Storage upload'),
      expect.any(GcsApiError),
    )
    expect(tracked('abort-cleanup')).toHaveLength(1)
  })
})

describe('getFile', () => {
  it('streams the object with alt=media and the bearer token', async () => {
    const seen = serve(() => new Response('file-bytes', { status: 200 }))

    const stream = await store().getFile(FILE_ID)

    expect(stream).not.toBeNull()
    expect((await readAll(stream as NodeJS.ReadableStream)).toString()).toBe('file-bytes')
    expect(seen[0].url).toBe(`${OBJECT_URL}?alt=media`)
    expect(seen[0].init?.method).toBe('GET')
    expect(headerOf(seen[0].init, 'authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
  })

  it('encodes the slash of a prefixed id into the object path', async () => {
    const seen = serve(() => new Response('x'))

    await store({ keyPrefix: 'backups/' }).getFile(`backups/${FILE_ID}`)

    expect(seen[0].url).toBe(`${BASE}/storage/v1/b/test-bucket/o/backups%2F${FILE_ID}?alt=media`)
  })

  it.each([
    ['a traversal', '../etc/passwd'],
    ['a plain name', 'photo.png'],
    ['an uppercase uuid', FILE_ID.toUpperCase()],
    ['a v1 uuid', 'abcdef01-2345-1567-89ab-cdef01234567'],
    ['another prefix', `other/${FILE_ID}`],
  ])('resolves null for %s without contacting the bucket', async (_label, id) => {
    expect(await store().getFile(id)).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('resolves null for a missing object in an existing bucket', async () => {
    const seen = serve((url) =>
      url === CHECK_URL
        ? jsonResponse({ kind: 'storage#objects' })
        : gcsErrorResponse(404, `No such object: test-bucket/${FILE_ID}`, 'notFound'),
    )

    expect(await store().getFile(FILE_ID)).toBeNull()
    expect(seen.map(({ url }) => url)).toEqual([`${OBJECT_URL}?alt=media`, CHECK_URL])
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('throws bucketNotFound when the bucket itself is missing', async () => {
    serve(() => gcsErrorResponse(404, 'The specified bucket does not exist.', 'notFound'))

    const error = await store()
      .getFile(FILE_ID)
      .catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(GcsApiError)
    expect(error).toMatchObject({ status: 404, code: 'bucketNotFound' })
    expect((error as Error).message).toContain('The bucket "test-bucket" does not exist.')
    expect(tracked('get')).toHaveLength(1)
  })

  it('keeps the object answer when the bucket cannot be checked', async () => {
    serve((url) =>
      url === CHECK_URL
        ? gcsErrorResponse(403, 'no storage.objects.list', 'forbidden')
        : gcsErrorResponse(404, 'No such object', 'notFound'),
    )

    expect(await store().getFile(FILE_ID)).toBeNull()
  })

  it('throws GcsApiError on a 5xx and reports it', async () => {
    serve(() => gcsErrorResponse(503, 'Backend Error', 'backendError'))

    await expect(store().getFile(FILE_ID)).rejects.toMatchObject({
      name: 'GcsApiError',
      status: 503,
      code: 'backendError',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ bond: 'uploads-gcs', operation: 'get', detail: 'status 503' }),
    )
  })

  it('reports a network failure', async () => {
    const failure = new TypeError('fetch failed')
    serve(() => Promise.reject(failure))

    await expect(store().getFile(FILE_ID)).rejects.toBe(failure)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'uploads-gcs',
      operation: 'get',
      error: failure,
    })
  })

  it('gives up on response headers after requestTimeoutMs', async () => {
    serve(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )

    await expect(store({ requestTimeoutMs: 20 }).getFile(FILE_ID)).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'Google Cloud Storage did not answer within 20 ms.',
    })
    expect(tracked('get')).toHaveLength(1)
  })

  it('honors a baseUrl override, without its trailing slash', async () => {
    const seen = serve(() => new Response('x'))

    await store({ baseUrl: 'http://localhost:4443/' }).getFile(FILE_ID)

    expect(seen[0].url).toBe(
      `http://localhost:4443/storage/v1/b/test-bucket/o/${FILE_ID}?alt=media`,
    )
  })

  it('honors GCS_BASE_URL, read at call time', async () => {
    const seen = serve(() => new Response('x'))
    const gcs = store()

    vi.stubEnv('GCS_BASE_URL', 'http://fake-gcs:4443')
    await gcs.getFile(FILE_ID)

    expect(seen[0].url).toBe(`http://fake-gcs:4443/storage/v1/b/test-bucket/o/${FILE_ID}?alt=media`)
  })
})

describe('headFile', () => {
  it('reads the metadata without downloading', async () => {
    const seen = serve(() =>
      jsonResponse({
        name: FILE_ID,
        size: '2048',
        etag: 'CJiJ7c3+8IIDEAE=',
        generation: '1702832400000000',
        contentType: 'image/png',
        updated: '2026-12-17T18:00:00.000Z',
      }),
    )

    expect(await store().headFile(FILE_ID)).toEqual({
      bytes: 2048,
      etag: 'CJiJ7c3+8IIDEAE=',
      generation: '1702832400000000',
      contentType: 'image/png',
      lastModified: new Date('2026-12-17T18:00:00.000Z'),
    })
    expect(seen[0].url).toBe(
      `${OBJECT_URL}?fields=name%2Csize%2Cetag%2Cgeneration%2CcontentType%2Cupdated`,
    )
  })

  it('resolves null for a missing object and an invalid id', async () => {
    serve((url) =>
      url === CHECK_URL ? jsonResponse({}) : gcsErrorResponse(404, 'No such object', 'notFound'),
    )

    expect(await store().headFile(FILE_ID)).toBeNull()
    expect(await store().headFile('nope')).toBeNull()
  })

  it('throws GcsApiError on a 403 and reports it', async () => {
    serve(() => gcsErrorResponse(403, 'denied', 'forbidden'))

    await expect(store().headFile(FILE_ID)).rejects.toBeInstanceOf(GcsApiError)
    expect(tracked('head')).toHaveLength(1)
  })
})

describe('deleteFile', () => {
  it('deletes the object', async () => {
    const seen = serve(() => new Response(null, { status: 204 }))

    await store().deleteFile(FILE_ID)

    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe(OBJECT_URL)
    expect(seen[0].init?.method).toBe('DELETE')
    expect(headerOf(seen[0].init, 'authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
  })

  it('ignores an invalid id without contacting the bucket', async () => {
    await store().deleteFile('../../other-tenant/file')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('resolves when the object is already gone', async () => {
    serve((url) =>
      url === CHECK_URL ? jsonResponse({}) : gcsErrorResponse(404, 'No such object', 'notFound'),
    )

    await expect(store().deleteFile(FILE_ID)).resolves.toBeUndefined()
  })

  it('throws when the bucket is missing', async () => {
    serve(() => gcsErrorResponse(404, 'The specified bucket does not exist.', 'notFound'))

    await expect(store().deleteFile(FILE_ID)).rejects.toMatchObject({ code: 'bucketNotFound' })
  })

  it('throws, logs and reports a vendor error', async () => {
    serve(() => gcsErrorResponse(500, 'Internal Error', 'backendError'))

    await expect(store().deleteFile(FILE_ID)).rejects.toMatchObject({ status: 500 })
    expect(mockLogger.error).toHaveBeenCalledWith(
      `Error deleting Cloud Storage file (id: ${FILE_ID})`,
      expect.any(GcsApiError),
    )
    expect(tracked('delete')).toHaveLength(1)
  })
})

describe('listFiles', () => {
  it('lists one page under the prefix, skipping objects the provider did not write', async () => {
    const seen = serve(() =>
      jsonResponse({
        items: [
          { name: `backups/${FILE_ID}`, size: '5', updated: '2026-12-17T18:00:00Z' },
          { name: 'backups/readme.txt', size: '1' },
        ],
        nextPageToken: 'next-page',
      }),
    )

    const page = await store({ keyPrefix: 'backups/' }).listFiles({
      maxResults: 2,
      pageToken: 'this-page',
    })

    expect(page).toEqual({
      files: [
        { id: `backups/${FILE_ID}`, bytes: 5, lastModified: new Date('2026-12-17T18:00:00Z') },
      ],
      nextPageToken: 'next-page',
    })
    const url = new URL(seen[0].url)
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/storage/v1/b/test-bucket/o`)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      prefix: 'backups/',
      delimiter: '/',
      maxResults: '2',
      pageToken: 'this-page',
      fields: 'items(name,size,etag,generation,contentType,updated),nextPageToken',
    })
  })

  it('returns an empty last page', async () => {
    serve(() => jsonResponse({}))
    expect(await store().listFiles()).toEqual({ files: [] })
  })

  it('refuses an out-of-range page size before any request', async () => {
    await expect(store().listFiles({ maxResults: 0 })).rejects.toBeInstanceOf(RangeError)
    await expect(store().listFiles({ maxResults: 1001 })).rejects.toBeInstanceOf(RangeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws and reports a vendor error', async () => {
    serve(() => gcsErrorResponse(403, 'denied', 'forbidden'))

    await expect(store().listFiles()).rejects.toBeInstanceOf(GcsApiError)
    expect(tracked('list')).toHaveLength(1)
  })
})

describe('getSignedUrl', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('signs a 15-minute GET URL for the object, offline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T18:20:00Z'))

    const url = await store().getSignedUrl(FILE_ID)

    expect(mockFetch).not.toHaveBeenCalled()
    const parsed = new URL(url ?? '')
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${BASE}/test-bucket/${FILE_ID}`)
    expect(parsed.searchParams.get('X-Goog-Algorithm')).toBe('GOOG4-RSA-SHA256')
    expect(parsed.searchParams.get('X-Goog-Credential')).toBe(
      `${CLIENT_EMAIL}/20261217/auto/storage/goog4_request`,
    )
    expect(parsed.searchParams.get('X-Goog-Date')).toBe('20261217T182000Z')
    expect(parsed.searchParams.get('X-Goog-Expires')).toBe('900')
    expect(parsed.searchParams.get('X-Goog-SignedHeaders')).toBe('host')

    let stringToSign = ''
    createV4SignedUrl({
      baseUrl: BASE,
      bucket: 'test-bucket',
      objectName: FILE_ID,
      method: 'GET',
      clientEmail: CLIENT_EMAIL,
      expiresInSeconds: 900,
      now: new Date('2026-12-17T18:20:00Z'),
      sign: (text) => {
        stringToSign = text
        return Buffer.alloc(0)
      },
    })
    expect(verifiesHex(stringToSign, parsed.searchParams.get('X-Goog-Signature') ?? '')).toBe(true)
  })

  it('always downloads, naming the file when asked', async () => {
    const url = await store().getSignedUrl(FILE_ID, {
      expiresInSeconds: 300,
      filename: 'report "final".pdf',
    })

    const parsed = new URL(url ?? '')
    expect(parsed.searchParams.get('X-Goog-Expires')).toBe('300')
    expect(parsed.searchParams.get('response-content-disposition')).toBe(
      `attachment; filename="report _final_.pdf"; filename*=UTF-8''report%20%22final%22.pdf`,
    )
  })

  it('replaces non-ASCII characters in the fallback name and keeps them in filename*', async () => {
    const name = `caf${String.fromCodePoint(0xe9)}.txt`
    const url = await store().getSignedUrl(FILE_ID, { filename: name })

    expect(new URL(url ?? '').searchParams.get('response-content-disposition')).toBe(
      `attachment; filename="caf_.txt"; filename*=UTF-8''caf%C3%A9.txt`,
    )
  })

  it('signs userProject in for a Requester Pays bucket', async () => {
    const url = await store({ userProject: 'billing-project' }).getSignedUrl(FILE_ID)
    expect(new URL(url ?? '').searchParams.get('userProject')).toBe('billing-project')
  })

  it('accepts the 7-day maximum and refuses anything outside 1..604800 s', async () => {
    await expect(store().getSignedUrl(FILE_ID, { expiresInSeconds: 604_800 })).resolves.toMatch(
      /X-Goog-Expires=604800/,
    )
    for (const expiresInSeconds of [0, 604_801, 1.5]) {
      await expect(store().getSignedUrl(FILE_ID, { expiresInSeconds })).rejects.toBeInstanceOf(
        RangeError,
      )
    }
  })

  it('resolves null for an id the provider does not mint', async () => {
    expect(await store().getSignedUrl('secrets/private.pdf')).toBeNull()
  })

  it('throws configNotConfiguredError, reported, without a key', async () => {
    await expect(createProvider({ bucket: 'test-bucket' }).getSignedUrl(FILE_ID)).rejects.toThrow(
      /^GCS_SERVICE_ACCOUNT_JSON is not set/,
    )
    expect(tracked('sign')).toHaveLength(1)
  })
})

describe('ping and close', () => {
  it('pings with a one-object list', async () => {
    const seen = serve(() => jsonResponse({ kind: 'storage#objects' }))

    await store().ping?.()

    expect(seen.map(({ url }) => url)).toEqual([CHECK_URL])
  })

  it('rejects and reports when the bucket does not answer', async () => {
    serve(() => gcsErrorResponse(403, 'denied', 'forbidden'))

    await expect(store().ping?.()).rejects.toBeInstanceOf(GcsApiError)
    expect(tracked('ping')).toHaveLength(1)
  })

  it('close() drops the cached token', async () => {
    serve(() => new Response(null, { status: 204 }))
    const gcs = store()

    await gcs.deleteFile(FILE_ID)
    await gcs.deleteFile(FILE_ID)
    expect(tokenCalls()).toBe(1)
    await gcs.close?.()
    await gcs.deleteFile(FILE_ID)
    expect(tokenCalls()).toBe(2)
  })
})

describe('createProvider', () => {
  it.each([
    ['a line break', 'bad\nprefix/'],
    ['the ACME challenge path', '.well-known/acme-challenge/'],
    ['a name past 1024 bytes', 'x'.repeat(989)],
  ])('refuses a keyPrefix with %s', (_label, keyPrefix) => {
    expect(() => createProvider({ bucket: 'b', credentials, keyPrefix })).toThrow(/keyPrefix/)
  })

  it('accepts the longest prefix that leaves room for the id', () => {
    expect(() =>
      createProvider({ bucket: 'b', credentials, keyPrefix: 'x'.repeat(988) }),
    ).not.toThrow()
  })

  it('exposes its bucket', () => {
    expect(store().bucket).toBe('test-bucket')
  })
})

describe('the default env-configured provider', () => {
  it('reads GCS_BUCKET, the key and GCS_PROJECT_ID at each call', async () => {
    const seen = serve(() => new Response('x'))
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', serviceAccountJson())
    vi.stubEnv('GCS_BUCKET', 'env-bucket')

    await provider.getFile(FILE_ID)
    vi.stubEnv('GCS_BUCKET', 'other-bucket')
    vi.stubEnv('GCS_PROJECT_ID', 'billing-project')
    await provider.getFile(FILE_ID)

    expect(seen.map(({ url }) => url)).toEqual([
      `${BASE}/storage/v1/b/env-bucket/o/${FILE_ID}?alt=media`,
      `${BASE}/storage/v1/b/other-bucket/o/${FILE_ID}?alt=media&userProject=billing-project`,
    ])
    expect(provider.bucket).toBe('other-bucket')
  })

  it('accepts GCS_CLIENT_EMAIL + GCS_PRIVATE_KEY', async () => {
    serve((_url, init) => receive(init, () => jsonResponse({})))
    vi.stubEnv('GCS_BUCKET', 'env-bucket')
    vi.stubEnv('GCS_CLIENT_EMAIL', CLIENT_EMAIL)
    vi.stubEnv('GCS_PRIVATE_KEY', keys.privateKey.replace(/\n/g, '\\n'))
    const source = new PassThrough()

    const { upload } = await import('../provider.js')
    const file = upload('f', source, info, vi.fn())
    source.end('x')
    await file.uploadPromise

    expect(file.uploaded).toBe(true)
  })

  it('names GCS_BUCKET with a tagged 503 when it is not set', async () => {
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', serviceAccountJson())
    const onError = vi.fn()

    provider.upload('f', new PassThrough(), info, onError)
    await expect(provider.getFile(FILE_ID)).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })

    expect((onError.mock.calls[0][0] as Error).message).toMatch(/^GCS_BUCKET is not set/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('module-level deleteFile and abortUpload delegate to it', async () => {
    const seen = serve(() => new Response(null, { status: 204 }))
    vi.stubEnv('GCS_SERVICE_ACCOUNT_JSON', serviceAccountJson())
    vi.stubEnv('GCS_BUCKET', 'env-bucket')

    const { abortUpload, deleteFile } = await import('../provider.js')
    await deleteFile(FILE_ID)
    await abortUpload({
      id: FILE_ID,
      fieldname: 'f',
      filename: '',
      encoding: '',
      mimetype: '',
      size: 0,
      uploaded: true,
    })

    expect(seen.map(({ url }) => url)).toEqual([`${BASE}/storage/v1/b/env-bucket/o/${FILE_ID}`])
  })

  it('configFromEnv() snapshots the env configuration', () => {
    vi.stubEnv('GCS_BUCKET', 'env-bucket')
    vi.stubEnv('GCS_BASE_URL', 'http://localhost:4443/')
    vi.stubEnv('GCS_PROJECT_ID', 'billing-project')

    expect(configFromEnv()).toEqual({
      bucket: 'env-bucket',
      baseUrl: 'http://localhost:4443',
      userProject: 'billing-project',
      requestTimeoutMs: 60_000,
    })
  })
})
