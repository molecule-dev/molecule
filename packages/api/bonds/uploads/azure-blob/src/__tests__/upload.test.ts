/**
 * Tests for streaming uploads: single Put Blob, staged blocks + Put Block List, refusals,
 * vendor and network failures, size limits, source errors and aborts — with a stubbed `fetch`.
 */
import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import { UploadAbortedError, UploadRefusedError } from '@molecule/api-uploads'

import { createProvider, provider } from '../provider.js'
import { AzureBlobApiError, AzureBlobTimeoutError } from '../transport.js'
import type { AzureBlobFile } from '../types.js'
import {
  accepted,
  ACCOUNT,
  azureError,
  azureHeadError,
  CONTAINER,
  created,
  expectSigned,
  type FetchMock,
  hangUntilAborted,
  KEY,
  networkFailure,
  sentRequest,
  UUID_PATTERN,
} from './helpers.js'

const { mockTrack } = vi.hoisted(() => ({ mockTrack: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrack,
}))

const mockLogger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const mockFetch: FetchMock = vi.fn<typeof fetch>()
const info = { filename: 'notes.txt', encoding: '7bit', mimeType: 'text/plain' }

/** A source stream that already holds `data` and has ended. */
const sourceOf = (data: string): PassThrough => {
  const stream = new PassThrough()
  stream.end(Buffer.from(data, 'utf8'))
  return stream
}

/** Awaits a file's uploadPromise and returns what it rejected with (fails if it resolved). */
const rejectionOf = async (file: AzureBlobFile): Promise<unknown> => {
  try {
    await file.uploadPromise
  } catch (error) {
    return error
  }
  throw new Error('uploadPromise resolved')
}

/** A provider with a tiny block size, so a few bytes exercise the staged-block path. */
const smallBlocks = (): ReturnType<typeof createProvider> =>
  createProvider({ accountName: ACCOUNT, accountKey: KEY, container: CONTAINER, blockSizeBytes: 4 })

describe('upload', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', undefined)
    vi.stubEnv('AZURE_STORAGE_BASE_URL', undefined)
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', ACCOUNT)
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_KEY', KEY)
    vi.stubEnv('AZURE_STORAGE_CONTAINER', CONTAINER)
    bond('logger', mockLogger)
  })

  afterEach(() => {
    unbond('logger')
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('stores a small file with one signed Put Blob', async () => {
    mockFetch.mockImplementation(async () => created())
    const onError = vi.fn()
    const file = provider.upload('file', sourceOf('hello world'), info, onError)

    expect(file.id).toMatch(UUID_PATTERN)
    await file.uploadPromise
    expect(onError).not.toHaveBeenCalled()
    expect(file).toMatchObject({
      fieldname: 'file',
      filename: 'notes.txt',
      encoding: '7bit',
      mimetype: 'text/plain',
      size: 11,
      uploaded: true,
      location: `https://${ACCOUNT}.blob.core.windows.net/${CONTAINER}/${file.id}`,
    })
    expect(file.abort).toBeUndefined()

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const request = sentRequest(mockFetch, 0)
    expect(request.method).toBe('PUT')
    expect(request.url.toString()).toBe(file.location)
    expect(request.redirect).toBe('error')
    expect(request.body?.toString('utf8')).toBe('hello world')
    expect(request.headers).toMatchObject({
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-blob-content-type': 'text/plain',
      'x-ms-blob-content-disposition': 'attachment',
    })
    expect(request.headers['content-type']).toBeUndefined()
    const signed = expectSigned(request)
    expect(signed.split('\n')[3]).toBe('11')
    expect(signed.endsWith(`\n/${ACCOUNT}/${CONTAINER}/${file.id}`)).toBe(true)
  })

  it('stores an empty file with an empty Put Blob', async () => {
    mockFetch.mockImplementation(async () => created())
    const file = provider.upload('file', sourceOf(''), info, vi.fn())
    await file.uploadPromise
    const request = sentRequest(mockFetch, 0)
    expect(request.body?.length).toBe(0)
    expect(expectSigned(request).split('\n')[3]).toBe('')
    expect(file).toMatchObject({ size: 0, uploaded: true })
  })

  it('stages blocks and commits them in order with Put Block List', async () => {
    mockFetch.mockImplementation(async () => created())
    const stream = new PassThrough()
    const file = smallBlocks().upload('file', stream, info, vi.fn())
    stream.write('abc')
    stream.write('defgh')
    stream.end('ij')
    await file.uploadPromise

    expect(mockFetch).toHaveBeenCalledTimes(4)
    const blocks = [0, 1, 2].map((i) => sentRequest(mockFetch, i))
    expect(blocks.map((b) => b.body?.toString('utf8'))).toEqual(['abcd', 'efgh', 'ij'])
    const ids = blocks.map((b) => {
      expect(b.method).toBe('PUT')
      expect(b.url.searchParams.get('comp')).toBe('block')
      expect(b.headers['x-ms-blob-type']).toBeUndefined()
      expectSigned(b)
      return b.url.searchParams.get('blockid') ?? ''
    })
    expect(ids.map((id) => Buffer.from(id, 'base64').toString('utf8'))).toEqual([
      'block-000000',
      'block-000001',
      'block-000002',
    ])
    expect(new Set(ids.map((id) => id.length)).size).toBe(1)

    const commit = sentRequest(mockFetch, 3)
    expect(commit.url.searchParams.get('comp')).toBe('blocklist')
    expect(commit.headers).toMatchObject({
      'content-type': 'application/xml',
      'x-ms-blob-content-type': 'text/plain',
      'x-ms-blob-content-disposition': 'attachment',
    })
    expect(commit.body?.toString('utf8')).toBe(
      `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map((id) => `<Latest>${id}</Latest>`).join('')}</BlockList>`,
    )
    expect(expectSigned(commit).split('\n')[5]).toBe('application/xml')
    expect(file).toMatchObject({ size: 10, uploaded: true })
  })

  it('commits exactly-full blocks without an empty tail block', async () => {
    mockFetch.mockImplementation(async () => created())
    const file = smallBlocks().upload('file', sourceOf('abcdefgh'), info, vi.fn())
    await file.uploadPromise
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(sentRequest(mockFetch, 2).url.searchParams.get('comp')).toBe('blocklist')
  })

  it('sends the access tier and the key prefix of a created provider', async () => {
    mockFetch.mockImplementation(async () => created())
    const store = createProvider({
      accountName: ACCOUNT,
      accountKey: KEY,
      container: CONTAINER,
      keyPrefix: 'tenant 1/files/',
      accessTier: 'Cool',
    })
    const file = store.upload('file', sourceOf('x'), info, vi.fn())
    await file.uploadPromise
    expect(file.id.startsWith('tenant 1/files/')).toBe(true)
    expect(file.id.slice('tenant 1/files/'.length)).toMatch(UUID_PATTERN)
    const request = sentRequest(mockFetch, 0)
    expect(request.url.pathname).toBe(`/${CONTAINER}/tenant%201/files/${file.id.split('/')[2]}`)
    expect(request.headers['x-ms-access-tier']).toBe('Cool')
    expectSigned(request)
  })

  it('sends a clean, signable content type for a messy declared type', async () => {
    mockFetch.mockImplementation(async () => created())
    const declared = `text/plain;  charset=utf-8${String.fromCodePoint(0xe9)}\t`
    const file = provider.upload('file', sourceOf('x'), { ...info, mimeType: declared }, vi.fn())
    await file.uploadPromise
    const request = sentRequest(mockFetch, 0)
    expect(request.headers['x-ms-blob-content-type']).toBe('text/plain; charset=utf-8')
    expect(file.mimetype).toBe(declared)
    expectSigned(request)
  })

  it('keeps an empty filename when the client sent none', async () => {
    mockFetch.mockImplementation(async () => created())
    const file = provider.upload('file', sourceOf('x'), { ...info, filename: undefined }, vi.fn())
    await file.uploadPromise
    expect(file.filename).toBe('')
  })

  it('refuses a type a browser runs without contacting Azure', async () => {
    const onError = vi.fn()
    const stream = sourceOf('<script>alert(1)</script>')
    const file = provider.upload('file', stream, { ...info, mimeType: 'text/html' }, onError)
    expect(onError).toHaveBeenCalledWith(expect.any(UploadRefusedError))
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ status: 415 })
    expect(await rejectionOf(file)).toBeInstanceOf(UploadRefusedError)
    expect(file.uploaded).toBe(false)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('stores a type a browser runs when the route allows it', async () => {
    mockFetch.mockImplementation(async () => created())
    const file = provider.upload(
      'file',
      sourceOf('<p>hi</p>'),
      { ...info, mimeType: 'text/html', allowActiveTypes: true },
      vi.fn(),
    )
    await file.uploadPromise
    expect(sentRequest(mockFetch, 0).headers['x-ms-blob-content-disposition']).toBe('attachment')
  })

  it('reports a missing secret through onError as configNotConfiguredError', async () => {
    vi.stubEnv('AZURE_STORAGE_ACCOUNT_KEY', undefined)
    const onError = vi.fn()
    const file = provider.upload('file', sourceOf('x'), info, onError)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringContaining('AZURE_STORAGE_ACCOUNT_KEY is not set'),
    })
    expect(await rejectionOf(file)).toBe(onError.mock.calls[0]?.[0])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reports an Azure error through onError, tracks it, and removes nothing it never wrote', async () => {
    mockFetch.mockImplementation(async () =>
      azureError(403, 'AuthenticationFailed', 'Server failed to authenticate the request.'),
    )
    const onError = vi.fn()
    const file = provider.upload('file', sourceOf('x'), info, onError)
    const error = await rejectionOf(file)

    expect(error).toBeInstanceOf(AzureBlobApiError)
    expect(error).toMatchObject({
      name: 'AzureBlobApiError',
      status: 403,
      code: 'AuthenticationFailed',
      body: { code: 'AuthenticationFailed', message: expect.stringContaining('Server failed') },
      message:
        'Azure Blob Storage error 403 (AuthenticationFailed): Server failed to authenticate the request.',
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(onError).toHaveBeenCalledWith(error)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'uploads-azure-blob',
      operation: 'upload',
      error: { name: 'AzureBlobHttp403' },
      detail: 'AuthenticationFailed',
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(file.uploaded).toBe(false)
  })

  it('removes staged blocks when a later block fails (empty Put Blob, then Delete Blob)', async () => {
    mockFetch
      .mockImplementationOnce(async () => created())
      .mockImplementationOnce(async () => azureError(500, 'InternalError'))
      .mockImplementationOnce(async () => created())
      .mockImplementationOnce(async () => accepted())
    const onError = vi.fn()
    const file = smallBlocks().upload('file', sourceOf('abcdefghij'), info, onError)
    const error = await rejectionOf(file)

    expect(error).toMatchObject({ status: 500, code: 'InternalError' })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(mockTrack).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'upload', error: { name: 'AzureBlobHttp500' } }),
    )
    expect(mockFetch).toHaveBeenCalledTimes(4)
    const reset = sentRequest(mockFetch, 2)
    expect(reset.method).toBe('PUT')
    expect(reset.url.search).toBe('')
    expect(reset.headers['x-ms-blob-type']).toBe('BlockBlob')
    expect(reset.body?.length).toBe(0)
    expectSigned(reset)
    const removed = sentRequest(mockFetch, 3)
    expect(removed.method).toBe('DELETE')
    expect(removed.url.pathname).toBe(`/${CONTAINER}/${file.id}`)
    expectSigned(removed)
    expect(mockLogger.error).not.toHaveBeenCalled()
  })

  it('logs, but does not throw, when removing a partial upload fails', async () => {
    mockFetch
      .mockImplementationOnce(async () => created())
      .mockImplementationOnce(async () => azureError(503, 'ServerBusy'))
      .mockImplementationOnce(async () => azureError(503, 'ServerBusy'))
    const file = smallBlocks().upload('file', sourceOf('abcdefgh'), info, vi.fn())
    expect(await rejectionOf(file)).toMatchObject({ status: 503 })
    expect(mockLogger.error).toHaveBeenCalledWith(
      `Error removing a partial Azure blob upload (id: ${file.id})`,
      expect.any(AzureBlobApiError),
    )
    expect(mockTrack).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'discard', error: { name: 'AzureBlobHttp503' } }),
    )
  })

  it('tracks a network failure, reports it, and deletes a blob whose write may have landed', async () => {
    const failure = networkFailure('ECONNRESET')
    mockFetch
      .mockImplementationOnce(async () => {
        throw failure
      })
      .mockImplementationOnce(async () => azureHeadError(404, 'BlobNotFound'))
    const onError = vi.fn()
    const file = provider.upload('file', sourceOf('x'), info, onError)

    expect(await rejectionOf(file)).toBe(failure)
    expect(onError).toHaveBeenCalledWith(failure)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'uploads-azure-blob',
      operation: 'upload',
      error: { name: 'AzureBlobNetworkError' },
      detail: 'ECONNRESET',
    })
    expect(sentRequest(mockFetch, 1).method).toBe('DELETE')
    expect(mockLogger.error).not.toHaveBeenCalled()
  })

  it('times out a request that gets no answer and tracks the timeout', async () => {
    mockFetch
      .mockImplementationOnce(hangUntilAborted)
      .mockImplementation(async () => azureHeadError(404, 'BlobNotFound'))
    const store = createProvider({
      accountName: ACCOUNT,
      accountKey: KEY,
      container: CONTAINER,
      requestTimeoutMs: 20,
    })
    const onError = vi.fn()
    const file = store.upload('file', sourceOf('x'), info, onError)
    const error = await rejectionOf(file)

    expect(error).toBeInstanceOf(AzureBlobTimeoutError)
    expect(error).toMatchObject({
      timeoutMs: 20,
      message: 'Azure Blob Storage did not answer within 20 ms.',
    })
    expect(onError).toHaveBeenCalledWith(error)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'uploads-azure-blob',
      operation: 'upload',
      error: { name: 'AzureBlobTimeoutError' },
    })
  })

  it('reports a source stream error once, without telemetry, and sends nothing', async () => {
    const onError = vi.fn()
    const stream = new PassThrough()
    const file = provider.upload('file', stream, info, onError)
    stream.write('partial')
    const failure = new Error('client went away')
    stream.destroy(failure)

    expect(await rejectionOf(file)).toBe(failure)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(failure)
    expect(mockTrack).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('never commits a file cut at the size limit, and removes its staged blocks', async () => {
    mockFetch.mockImplementation(async () => created())
    const onError = vi.fn()
    const stream = new PassThrough()
    const file = smallBlocks().upload('file', stream, info, onError)
    stream.write('abcdef')
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    stream.emit('limit')
    stream.end()

    const error = await rejectionOf(file)
    expect(error).toBeInstanceOf(UploadRefusedError)
    expect(error).toMatchObject({ status: 413, errorKey: 'uploads.error.streamLimitReached' })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(error)
    const calls = mockFetch.mock.calls.map((_call, i) => sentRequest(mockFetch, i))
    expect(calls.some((c) => c.url.searchParams.get('comp') === 'blocklist')).toBe(false)
    expect(calls.slice(-2).map((c) => [c.method, c.url.search, c.body?.length ?? 0])).toEqual([
      ['PUT', '', 0],
      ['DELETE', '', 0],
    ])
    expect(file.uploaded).toBe(false)
  })

  describe('abortUpload', () => {
    it('rejects uploadPromise with UploadAbortedError before anything was sent, without onError', async () => {
      const onError = vi.fn()
      const stream = new PassThrough()
      const file = provider.upload('file', stream, info, onError)
      stream.write('some bytes')

      await provider.abortUpload(file)

      expect(await rejectionOf(file)).toBeInstanceOf(UploadAbortedError)
      expect(onError).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
      expect(file.stream).toBeUndefined()
      expect(file.abort).toBeUndefined()
    })

    it('cancels an in-flight Put Blob and deletes the blob it may have written', async () => {
      mockFetch
        .mockImplementationOnce(hangUntilAborted)
        .mockImplementationOnce(async () => azureHeadError(404, 'BlobNotFound'))
      const onError = vi.fn()
      const file = provider.upload('file', sourceOf('hello'), info, onError)
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
      expect(sentRequest(mockFetch, 0).signal?.aborted).toBe(false)

      await provider.abortUpload(file)

      expect(await rejectionOf(file)).toBeInstanceOf(UploadAbortedError)
      expect(onError).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(sentRequest(mockFetch, 1).method).toBe('DELETE')
    })

    it('cancels an in-flight block and drops the staged blocks', async () => {
      mockFetch
        .mockImplementationOnce(async () => created())
        .mockImplementationOnce(hangUntilAborted)
        .mockImplementation(async () => created())
      const onError = vi.fn()
      const stream = new PassThrough()
      const file = smallBlocks().upload('file', stream, info, onError)
      stream.write('abcdefghi')
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2))

      await provider.abortUpload(file)

      expect(await rejectionOf(file)).toBeInstanceOf(UploadAbortedError)
      expect(onError).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(4)
      expect([sentRequest(mockFetch, 2).method, sentRequest(mockFetch, 3).method]).toEqual([
        'PUT',
        'DELETE',
      ])
      expect(sentRequest(mockFetch, 2).body?.length).toBe(0)
    })

    it('removes a blob whose commit landed just before the abort', async () => {
      let answerCommit: (response: Response) => void = () => {}
      mockFetch
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              answerCommit = resolve
            }),
        )
        .mockImplementationOnce(async () => accepted())
      const file = provider.upload('file', sourceOf('hello'), info, vi.fn())
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))

      // The commit answers 201 while the abort is already underway (the fetch ignores the signal).
      const aborting = provider.abortUpload(file)
      answerCommit(created())
      await aborting

      expect(await rejectionOf(file)).toBeInstanceOf(UploadAbortedError)
      expect(file.uploaded).toBe(false)
      expect(sentRequest(mockFetch, 1).method).toBe('DELETE')
    })

    it('is a no-op once the upload has finished', async () => {
      mockFetch.mockImplementation(async () => created())
      const file = provider.upload('file', sourceOf('x'), info, vi.fn())
      await file.uploadPromise
      await provider.abortUpload(file)
      expect(file.uploaded).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('works through file.abort() too', async () => {
      const stream = new PassThrough()
      const file = provider.upload('file', stream, info, vi.fn())
      await file.abort?.()
      expect(await rejectionOf(file)).toBeInstanceOf(UploadAbortedError)
    })
  })
})
