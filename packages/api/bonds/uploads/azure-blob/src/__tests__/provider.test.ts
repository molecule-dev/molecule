/**
 * Tests for reading, deleting, probing and URL generation, and for how the default provider reads
 * its configuration — with a stubbed `fetch`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'

import {
  AZURE_BLOB_DEFAULT_PRESIGN_SECONDS,
  AZURE_BLOB_MAX_PRESIGN_SECONDS,
  createProvider,
  deleteFile,
  getFile,
  provider,
} from '../provider.js'
import { blobSasStringToSign } from '../signing.js'
import { AzureBlobApiError } from '../transport.js'
import {
  accepted,
  ACCOUNT,
  azureError,
  azureHeadError,
  CONTAINER,
  expectSigned,
  type FetchMock,
  hmac,
  KEY,
  networkFailure,
  readAll,
  sentRequest,
  VALID_ID,
} from './helpers.js'

const { mockTrack } = vi.hoisted(() => ({ mockTrack: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrack,
}))

const mockLogger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const mockFetch: FetchMock = vi.fn<typeof fetch>()
const BLOB_URL = `https://${ACCOUNT}.blob.core.windows.net/${CONTAINER}/${VALID_ID}`
const INVALID_IDS = [
  '../etc/passwd',
  `${VALID_ID}/..`,
  'not-a-uuid',
  '',
  `x${VALID_ID}`,
  VALID_ID.toUpperCase(),
]

describe('Azure Blob provider', () => {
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
    vi.useRealTimers()
  })

  describe('getFile', () => {
    it('streams the blob with a signed GET', async () => {
      mockFetch.mockImplementation(async () => new Response('hello world', { status: 200 }))
      const stream = await provider.getFile(VALID_ID)
      expect(stream).not.toBeNull()
      expect(await readAll(stream as NodeJS.ReadableStream)).toBe('hello world')

      const request = sentRequest(mockFetch, 0)
      expect(request.method).toBe('GET')
      expect(request.url.toString()).toBe(BLOB_URL)
      expect(request.redirect).toBe('error')
      expect(expectSigned(request).endsWith(`\n/${ACCOUNT}/${CONTAINER}/${VALID_ID}`)).toBe(true)
    })

    it('is also exported as a module-level function', async () => {
      mockFetch.mockImplementation(async () => new Response('x', { status: 200 }))
      expect(await readAll((await getFile(VALID_ID)) as NodeJS.ReadableStream)).toBe('x')
    })

    it('resolves null for BlobNotFound', async () => {
      mockFetch.mockImplementation(async () => azureError(404, 'BlobNotFound'))
      expect(await provider.getFile(VALID_ID)).toBeNull()
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it.each(INVALID_IDS)('resolves null for the id %j without contacting Azure', async (id) => {
      expect(await provider.getFile(id)).toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws and tracks a missing container (misconfiguration stays loud)', async () => {
      mockFetch.mockImplementation(async () =>
        azureError(404, 'ContainerNotFound', 'The specified container does not exist.'),
      )
      const error = await provider.getFile(VALID_ID).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(AzureBlobApiError)
      expect(error).toMatchObject({ status: 404, code: 'ContainerNotFound' })
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'uploads-azure-blob',
        operation: 'get',
        error: { name: 'AzureBlobHttp404' },
        detail: 'ContainerNotFound',
      })
    })

    it('throws on a 404 that names no blob (a proxy page), with the text as detail', async () => {
      mockFetch.mockImplementation(
        async () => new Response('<html>Not Found</html>', { status: 404 }),
      )
      await expect(provider.getFile(VALID_ID)).rejects.toThrow(
        'Azure Blob Storage error 404: <html>Not Found</html>',
      )
    })

    it('tracks and rethrows a network failure', async () => {
      const failure = networkFailure('ENOTFOUND')
      mockFetch.mockRejectedValue(failure)
      await expect(provider.getFile(VALID_ID)).rejects.toBe(failure)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'uploads-azure-blob',
        operation: 'get',
        error: { name: 'AzureBlobNetworkError' },
        detail: 'ENOTFOUND',
      })
    })

    it('cancels the response body when the consumer stops early', async () => {
      const cancel = vi.fn()
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
        },
        cancel,
      })
      mockFetch.mockImplementation(async () => new Response(body, { status: 200 }))
      const stream = await provider.getFile(VALID_ID)
      for await (const chunk of stream as NodeJS.ReadableStream) {
        expect(Buffer.from(chunk as Buffer)).toEqual(Buffer.from([1, 2, 3]))
        break
      }
      await vi.waitFor(() => expect(cancel).toHaveBeenCalled())
    })

    it('throws configNotConfiguredError, without a request, when the container is not set', async () => {
      vi.stubEnv('AZURE_STORAGE_CONTAINER', undefined)
      await expect(provider.getFile(VALID_ID)).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('AZURE_STORAGE_CONTAINER is not set'),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('headFile', () => {
    it('returns size, ETag and modification time from a signed HEAD', async () => {
      mockFetch.mockImplementation(
        async () =>
          new Response(null, {
            status: 200,
            headers: {
              'content-length': '1234',
              etag: '"0x8DCABC"',
              'last-modified': 'Thu, 17 Dec 2026 10:00:00 GMT',
            },
          }),
      )
      expect(await provider.headFile(VALID_ID)).toEqual({
        bytes: 1234,
        etag: '"0x8DCABC"',
        lastModified: new Date('2026-12-17T10:00:00Z'),
      })
      const request = sentRequest(mockFetch, 0)
      expect(request.method).toBe('HEAD')
      expectSigned(request)
    })

    it('resolves null for BlobNotFound (bodiless HEAD error)', async () => {
      mockFetch.mockImplementation(async () => azureHeadError(404, 'BlobNotFound'))
      expect(await provider.headFile(VALID_ID)).toBeNull()
    })

    it('throws for a missing container, told apart by its error code', async () => {
      mockFetch.mockImplementation(async () => azureHeadError(404, 'ContainerNotFound'))
      await expect(provider.headFile(VALID_ID)).rejects.toMatchObject({
        name: 'AzureBlobApiError',
        code: 'ContainerNotFound',
        message: 'Azure Blob Storage error 404 (ContainerNotFound): no response body',
      })
      expect(mockTrack).toHaveBeenCalledWith(expect.objectContaining({ operation: 'head' }))
    })

    it('resolves null for an invalid id without contacting Azure', async () => {
      expect(await provider.headFile('../x')).toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('deleteFile', () => {
    it('deletes the blob and its snapshots with a signed DELETE', async () => {
      mockFetch.mockImplementation(async () => accepted())
      await deleteFile(VALID_ID)
      const request = sentRequest(mockFetch, 0)
      expect(request.method).toBe('DELETE')
      expect(request.url.toString()).toBe(BLOB_URL)
      expect(request.headers['x-ms-delete-snapshots']).toBe('include')
      expect(expectSigned(request)).toContain('\nx-ms-delete-snapshots:include\n')
    })

    it('resolves when the blob is already gone', async () => {
      mockFetch.mockImplementation(async () => azureError(404, 'BlobNotFound'))
      await expect(provider.deleteFile(VALID_ID)).resolves.toBeUndefined()
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('logs, tracks and throws a vendor failure', async () => {
      mockFetch.mockImplementation(async () => azureError(409, 'LeaseIdMissing'))
      await expect(provider.deleteFile(VALID_ID)).rejects.toMatchObject({ status: 409 })
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'uploads-azure-blob',
        operation: 'delete',
        error: { name: 'AzureBlobHttp409' },
        detail: 'LeaseIdMissing',
      })
      expect(mockLogger.error).toHaveBeenCalledWith(
        `Error deleting Azure blob (id: ${VALID_ID})`,
        expect.any(AzureBlobApiError),
      )
    })

    it.each(INVALID_IDS)('ignores the id %j without contacting Azure', async (id) => {
      await provider.deleteFile(id)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('ping', () => {
    it('sends a signed Get Container Properties request', async () => {
      mockFetch.mockImplementation(async () => new Response(null, { status: 200 }))
      await provider.ping()
      const request = sentRequest(mockFetch, 0)
      expect(request.method).toBe('HEAD')
      expect(request.url.toString()).toBe(
        `https://${ACCOUNT}.blob.core.windows.net/${CONTAINER}?restype=container`,
      )
      expect(expectSigned(request).endsWith(`\n/${ACCOUNT}/${CONTAINER}\nrestype:container`)).toBe(
        true,
      )
    })

    it('rejects and tracks a wrong key or missing container', async () => {
      mockFetch.mockImplementation(async () => azureHeadError(403, 'AuthenticationFailed'))
      await expect(provider.ping()).rejects.toMatchObject({
        status: 403,
        code: 'AuthenticationFailed',
      })
      expect(mockTrack).toHaveBeenCalledWith(expect.objectContaining({ operation: 'ping' }))
    })
  })

  describe('getUrl', () => {
    it('returns the plain blob URL, or null for an invalid id', () => {
      expect(provider.getUrl(VALID_ID)).toBe(BLOB_URL)
      expect(provider.getUrl('../x')).toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getPresignedUrl', () => {
    const NOW = new Date('2026-12-17T10:00:00Z')

    /** Recomputes the signature of a presigned URL from its own parameters. */
    const expectValidSas = (url: URL, accountName = ACCOUNT, container = CONTAINER): void => {
      const params = url.searchParams
      const expected = hmac(
        KEY,
        blobSasStringToSign(accountName, {
          container,
          blobName: VALID_ID,
          permissions: params.get('sp') ?? '',
          expiresOn: new Date(params.get('se') ?? ''),
          ...(params.get('spr') ? { protocol: 'https' as const } : {}),
          contentDisposition: params.get('rscd') ?? '',
          contentType: params.get('rsct') ?? '',
        }),
      )
      expect(params.get('sig')).toBe(expected)
    }

    it('signs a read-only, blob-scoped, https-only download link valid for 15 minutes', () => {
      vi.useFakeTimers({ toFake: ['Date'], now: NOW })
      const url = new URL(provider.getPresignedUrl(VALID_ID) ?? '')
      expect(`${url.origin}${url.pathname}`).toBe(BLOB_URL)
      expect(Object.fromEntries(url.searchParams)).toEqual({
        sv: '2023-11-03',
        se: '2026-12-17T10:15:00Z',
        sr: 'b',
        sp: 'r',
        spr: 'https',
        rscd: 'attachment',
        rsct: 'application/octet-stream',
        sig: expect.any(String),
      })
      expect(AZURE_BLOB_DEFAULT_PRESIGN_SECONDS).toBe(900)
      expectValidSas(url)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('names the download file in ASCII and UTF-8 and honours a custom expiry', () => {
      vi.useFakeTimers({ toFake: ['Date'], now: NOW })
      const filename = `r${String.fromCodePoint(0xe9)}sum${String.fromCodePoint(0xe9)} "final".pdf`
      const url = new URL(
        provider.getPresignedUrl(VALID_ID, { filename, expiresInSeconds: 60 }) ?? '',
      )
      expect(url.searchParams.get('se')).toBe('2026-12-17T10:01:00Z')
      expect(url.searchParams.get('rscd')).toBe(
        `attachment; filename="r_sum_ _final_.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      )
      expectValidSas(url)
    })

    it('shows an image inline but keeps a type a browser runs as a download', () => {
      const image = new URL(
        provider.getPresignedUrl(VALID_ID, { inline: true, type: 'Image/PNG; charset=x' }) ?? '',
      )
      expect(image.searchParams.get('rscd')).toBe('inline')
      expect(image.searchParams.get('rsct')).toBe('image/png')
      expectValidSas(image)

      const html = new URL(
        provider.getPresignedUrl(VALID_ID, { inline: true, type: 'text/html' }) ?? '',
      )
      expect(html.searchParams.get('rscd')).toBe('attachment')
      expect(html.searchParams.get('rsct')).toBe('application/octet-stream')
    })

    it('omits spr for an http (Azurite) endpoint', () => {
      vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', 'devstoreaccount1')
      vi.stubEnv('AZURE_STORAGE_BASE_URL', 'http://127.0.0.1:10000/devstoreaccount1')
      const url = new URL(provider.getPresignedUrl(VALID_ID) ?? '')
      expect(`${url.origin}${url.pathname}`).toBe(
        `http://127.0.0.1:10000/devstoreaccount1/${CONTAINER}/${VALID_ID}`,
      )
      expect(url.searchParams.has('spr')).toBe(false)
      expectValidSas(url, 'devstoreaccount1')
    })

    it('returns null for an invalid id and refuses an out-of-range expiry', () => {
      expect(provider.getPresignedUrl('../x')).toBeNull()
      expect(() => provider.getPresignedUrl(VALID_ID, { expiresInSeconds: 0 })).toThrow(RangeError)
      expect(() =>
        provider.getPresignedUrl(VALID_ID, {
          expiresInSeconds: AZURE_BLOB_MAX_PRESIGN_SECONDS + 1,
        }),
      ).toThrow(/at most 604800/)
    })
  })

  describe('configuration wiring', () => {
    it('signs path-style Azurite requests with the account named twice', async () => {
      vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', 'devstoreaccount1')
      vi.stubEnv('AZURE_STORAGE_BASE_URL', 'http://127.0.0.1:10000/devstoreaccount1/')
      mockFetch.mockImplementation(async () => accepted())
      await provider.deleteFile(VALID_ID)
      const request = sentRequest(mockFetch, 0)
      expect(request.url.toString()).toBe(
        `http://127.0.0.1:10000/devstoreaccount1/${CONTAINER}/${VALID_ID}`,
      )
      expect(
        expectSigned(request, 'devstoreaccount1').endsWith(
          `\n/devstoreaccount1/devstoreaccount1/${CONTAINER}/${VALID_ID}`,
        ),
      ).toBe(true)
    })

    it('uses the connection string account, key and BlobEndpoint', async () => {
      const otherKey = Buffer.from('another-test-account-key-abcdefghijk', 'utf8').toString(
        'base64',
      )
      vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', undefined)
      vi.stubEnv('AZURE_STORAGE_ACCOUNT_KEY', undefined)
      vi.stubEnv(
        'AZURE_STORAGE_CONNECTION_STRING',
        `DefaultEndpointsProtocol=https;AccountName=fromcs;AccountKey=${otherKey};BlobEndpoint=https://files.example.com`,
      )
      mockFetch.mockImplementation(async () => accepted())
      await provider.deleteFile(VALID_ID)
      const request = sentRequest(mockFetch, 0)
      expect(request.url.toString()).toBe(`https://files.example.com/${CONTAINER}/${VALID_ID}`)
      expectSigned(request, 'fromcs', otherKey)
    })

    it('reads the environment at every operation', () => {
      expect(provider.getUrl(VALID_ID)).toContain(`https://${ACCOUNT}.blob.`)
      expect(provider.container).toBe(CONTAINER)
      vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', 'secondacct')
      vi.stubEnv('AZURE_STORAGE_CONTAINER', 'other')
      expect(provider.getUrl(VALID_ID)).toBe(
        `https://secondacct.blob.core.windows.net/other/${VALID_ID}`,
      )
      expect(provider.container).toBe('other')
    })

    it("reports an empty container name when the default's is unset", () => {
      vi.stubEnv('AZURE_STORAGE_CONTAINER', undefined)
      expect(provider.container).toBe('')
    })
  })

  describe('createProvider', () => {
    it('validates eagerly and reads nothing from the environment', () => {
      expect(() =>
        createProvider({ accountName: ACCOUNT, accountKey: KEY, container: 'Bad_Name' }),
      ).toThrow(/container name "Bad_Name" is invalid/)
      vi.stubEnv('AZURE_STORAGE_ACCOUNT_NAME', 'envacct')
      const store = createProvider({
        accountName: 'storeacct',
        accountKey: KEY,
        container: 'backups',
        keyPrefix: 'db/',
        baseUrl: 'https://backup.example.com',
      })
      expect(store.container).toBe('backups')
      expect(store.getUrl(`db/${VALID_ID}`)).toBe(
        `https://backup.example.com/backups/db/${VALID_ID}`,
      )
      expect(store.getUrl(VALID_ID)).toBeNull()
    })

    it('accepts only ids under its own prefix', async () => {
      const store = createProvider({
        accountName: ACCOUNT,
        accountKey: KEY,
        container: CONTAINER,
        keyPrefix: 'db/',
      })
      mockFetch.mockImplementation(async () => new Response('x', { status: 200 }))
      expect(await store.getFile(VALID_ID)).toBeNull()
      expect(await store.getFile(`db/../${VALID_ID}`)).toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(await store.getFile(`db/${VALID_ID}`)).not.toBeNull()
      expect(sentRequest(mockFetch, 0).url.pathname).toBe(`/${CONTAINER}/db/${VALID_ID}`)
    })

    it('honours its own request timeout for reads', async () => {
      const store = createProvider({
        accountName: ACCOUNT,
        accountKey: KEY,
        container: CONTAINER,
        requestTimeoutMs: 15,
      })
      mockFetch.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          }),
      )
      await expect(store.headFile(VALID_ID)).rejects.toMatchObject({
        name: 'AzureBlobTimeoutError',
        timeoutMs: 15,
      })
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'uploads-azure-blob',
        operation: 'head',
        error: { name: 'AzureBlobTimeoutError' },
      })
    })
  })
})
