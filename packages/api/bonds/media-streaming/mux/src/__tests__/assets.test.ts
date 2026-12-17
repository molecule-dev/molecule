/**
 * Tests for the Mux asset / direct-upload REST operations and the shared
 * HTTP layer (auth, base URL, errors, telemetry).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  createAsset,
  createDirectUpload,
  deleteAsset,
  getAsset,
  getDirectUpload,
  uploadMedia,
  waitForUploadAsset,
} from '../assets.js'
import { MUX_DEFAULT_BASE_URL } from '../constants.js'
import { MuxApiError, MuxInvalidResponseError, MuxUploadError } from '../errors.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const AUTH = `Basic ${Buffer.from('test-token-id:test-token-secret').toString('base64')}`

/**
 * Builds a JSON response the way Mux answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Reads one recorded fetch call.
 * @param index - Zero-based call index.
 * @returns The URL, init, headers and parsed JSON body of that call.
 */
const call = (index = 0): { url: string; init: RequestInit; headers: Headers; json: unknown } => {
  const recorded = mockFetch.mock.calls[index]
  if (!recorded) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = recorded
  if (!init) throw new Error(`fetch call ${index} was made without options`)
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    json: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  }
}

/**
 * Captures the rejection of a promise.
 * @param promise - The promise expected to reject.
 * @returns The rejection reason.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

const assetData = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'asset123',
  status: 'preparing',
  created_at: '1607452572',
  playback_ids: [{ id: 'play123', policy: 'public' }],
  ...overrides,
})

const uploadData = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'upload123',
  status: 'waiting',
  url: 'https://storage.googleapis.com/video-storage-us-east1-uploads/upload123?Signature=x',
  timeout: 3600,
  ...overrides,
})

describe('Mux REST operations', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.MUX_TOKEN_ID = 'test-token-id'
    process.env.MUX_TOKEN_SECRET = 'test-token-secret'
    delete process.env.MUX_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('createAsset', () => {
    it('POSTs a URL ingest to /assets with Basic auth and public playback by default', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: assetData() }))

      const asset = await createAsset({ url: 'https://cdn.example.com/intro.mp4' })

      const { url, init, headers, json } = call()
      expect(url).toBe('https://api.mux.com/video/v1/assets')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('authorization')).toBe(AUTH)
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(json).toEqual({
        inputs: [{ url: 'https://cdn.example.com/intro.mp4' }],
        playback_policies: ['public'],
      })
      expect(asset).toEqual({
        id: 'asset123',
        status: 'preparing',
        created_at: '1607452572',
        playback_ids: [{ id: 'play123', policy: 'public' }],
        tracks: [],
      })
    })

    it('maps camelCase settings to Mux fields', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: assetData() }))

      await createAsset({
        url: 'http://cdn.example.com/intro.mp4',
        playbackPolicy: 'signed',
        videoQuality: 'plus',
        maxResolutionTier: '2160p',
        passthrough: 'media-42',
        test: true,
      })

      expect(call().json).toEqual({
        inputs: [{ url: 'http://cdn.example.com/intro.mp4' }],
        playback_policies: ['signed'],
        video_quality: 'plus',
        max_resolution_tier: '2160p',
        passthrough: 'media-42',
        test: true,
      })
    })

    it.each(['ftp://cdn.example.com/a.mp4', 'mux://assets/abc', 'not a url', '/local/file.mp4'])(
      'rejects the non-http(s) URL %s without calling Mux',
      async (url) => {
        await expect(createAsset({ url })).rejects.toThrow(/absolute http\(s\) URLs only/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )
  })

  describe('getAsset', () => {
    it('GETs /assets/{id} and narrows the asset', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: assetData({
            status: 'errored',
            duration: 12.5,
            max_resolution_tier: '1080p',
            resolution_tier: '720p',
            video_quality: 'basic',
            aspect_ratio: '16:9',
            passthrough: 'media-42',
            upload_id: 'upload123',
            test: false,
            unknown_field: 'dropped',
            playback_ids: [
              { id: 'play123', policy: 'public' },
              { id: 'sig123', policy: 'signed' },
              { id: 42, policy: 'public' },
              { id: 'odd', policy: 'unknown' },
            ],
            tracks: [
              { id: 'v1', type: 'video', duration: 12.5, max_width: 1280, max_height: 720 },
              { id: 'a1', type: 'audio' },
              { id: 'x', type: 'weird' },
              'junk',
            ],
            errors: { type: 'invalid_input', messages: ['bad codec', 7] },
          }),
        }),
      )

      const asset = await getAsset('asset123')

      const { url, init, headers } = call()
      expect(url).toBe('https://api.mux.com/video/v1/assets/asset123')
      expect(init.method).toBe('GET')
      expect(init.body).toBeUndefined()
      expect(headers.get('content-type')).toBeNull()
      expect(asset).toEqual({
        id: 'asset123',
        status: 'errored',
        created_at: '1607452572',
        duration: 12.5,
        max_resolution_tier: '1080p',
        resolution_tier: '720p',
        video_quality: 'basic',
        aspect_ratio: '16:9',
        passthrough: 'media-42',
        upload_id: 'upload123',
        test: false,
        playback_ids: [
          { id: 'play123', policy: 'public' },
          { id: 'sig123', policy: 'signed' },
        ],
        tracks: [
          { id: 'v1', type: 'video', duration: 12.5, max_width: 1280, max_height: 720 },
          { id: 'a1', type: 'audio' },
        ],
        errors: { type: 'invalid_input', messages: ['bad codec'] },
      })
    })

    it.each(['../assets', 'a/b', 'a?b', '', 'x'.repeat(256)])(
      'rejects the unsafe asset id %j without calling Mux',
      async (assetId) => {
        await expect(getAsset(assetId)).rejects.toThrow(/Invalid asset id/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )
  })

  describe('deleteAsset', () => {
    it('DELETEs /assets/{id} and resolves on 204', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }))

      await expect(deleteAsset('asset123')).resolves.toBeUndefined()

      const { url, init } = call()
      expect(url).toBe('https://api.mux.com/video/v1/assets/asset123')
      expect(init.method).toBe('DELETE')
    })
  })

  describe('createDirectUpload', () => {
    it('POSTs /uploads with new-asset settings, cors_origin and timeout', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: uploadData() }))

      const upload = await createDirectUpload({
        corsOrigin: 'https://app.example.com',
        timeout: 900,
        videoQuality: 'basic',
      })

      const { url, init, json } = call()
      expect(url).toBe('https://api.mux.com/video/v1/uploads')
      expect(init.method).toBe('POST')
      expect(json).toEqual({
        new_asset_settings: { playback_policies: ['public'], video_quality: 'basic' },
        cors_origin: 'https://app.example.com',
        timeout: 900,
      })
      expect(upload).toEqual({
        id: 'upload123',
        status: 'waiting',
        url: 'https://storage.googleapis.com/video-storage-us-east1-uploads/upload123?Signature=x',
        timeout: 3600,
      })
    })

    it('rejects an upload response without a url and reports it', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: uploadData({ url: undefined }) }))

      const error = await rejectionOf(createDirectUpload())

      expect(error).toBeInstanceOf(MuxInvalidResponseError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'createDirectUpload',
        error: { name: 'MuxInvalidResponseError' },
      })
    })
  })

  describe('getDirectUpload', () => {
    it('GETs /uploads/{id} and exposes asset_id and error details', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: uploadData({
            status: 'asset_created',
            asset_id: 'asset123',
            cors_origin: 'https://app.example.com',
            test: true,
            error: { type: 'none', message: 'n/a' },
          }),
        }),
      )

      const upload = await getDirectUpload('upload123')

      expect(call().url).toBe('https://api.mux.com/video/v1/uploads/upload123')
      expect(upload.asset_id).toBe('asset123')
      expect(upload.cors_origin).toBe('https://app.example.com')
      expect(upload.test).toBe(true)
      expect(upload.error).toEqual({ type: 'none', message: 'n/a' })
    })
  })

  describe('uploadMedia', () => {
    it('PUTs exactly the bytes to the signed URL without Mux credentials', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 200 }))
      const bytes = Buffer.from('hello world').subarray(6)

      await uploadMedia('https://storage.googleapis.com/bucket/upload123?Signature=x', bytes)

      const { url, init, headers } = call()
      expect(url).toBe('https://storage.googleapis.com/bucket/upload123?Signature=x')
      expect(init.method).toBe('PUT')
      expect(init.redirect).toBe('error')
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('content-type')).toBe('application/octet-stream')
      expect(init.body).toBeInstanceOf(Uint8Array)
      expect(Buffer.from(init.body as Uint8Array).toString('utf8')).toBe('world')
    })

    it('sends the signed URL unchanged, including a trailing slash', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 200 }))

      await uploadMedia('https://uploads.example.com/signed/abc/', Buffer.from('x'))

      expect(call().url).toBe('https://uploads.example.com/signed/abc/')
    })

    it('refuses a non-https upload URL', async () => {
      await expect(
        uploadMedia('http://storage.example.com/upload', Buffer.from('x')),
      ).rejects.toThrow(/Mux upload URL must be an https URL/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('maps an upload rejection to MuxApiError and reports it', async () => {
      mockFetch.mockResolvedValueOnce(new Response('AccessDenied', { status: 403 }))

      const error = await rejectionOf(
        uploadMedia('https://storage.googleapis.com/bucket/upload123', Buffer.from('x')),
      )

      expect(error).toBeInstanceOf(MuxApiError)
      if (!(error instanceof MuxApiError)) throw new Error('unreachable')
      expect(error.service).toBe('Mux upload')
      expect(error.message).toBe('Mux upload error 403: AccessDenied')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'uploadMedia',
        error: { name: 'MuxHttp403' },
      })
    })
  })

  describe('waitForUploadAsset', () => {
    it('polls until the upload has an asset id', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, { data: uploadData() }))
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: uploadData({ status: 'asset_created', asset_id: 'asset123' }),
          }),
        )

      await expect(
        waitForUploadAsset('upload123', { pollIntervalMs: 0, timeoutMs: 5_000 }),
      ).resolves.toBe('asset123')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it.each(['errored', 'cancelled', 'timed_out'])(
      'throws MuxUploadError when the upload ends %s',
      async (status) => {
        mockFetch.mockResolvedValueOnce(
          jsonResponse(200, {
            data: uploadData({ status, error: { type: 'invalid_file', message: 'Bad file' } }),
          }),
        )

        const error = await rejectionOf(
          waitForUploadAsset('upload123', { pollIntervalMs: 0, timeoutMs: 5_000 }),
        )

        expect(error).toBeInstanceOf(MuxUploadError)
        if (!(error instanceof MuxUploadError)) throw new Error('unreachable')
        expect(error.status).toBe(status)
        expect(error.uploadId).toBe('upload123')
        expect(error.message).toContain('Bad file')
        expect(trackBondFailure).toHaveBeenCalledWith({
          bond: 'media-streaming-mux',
          operation: 'waitForUploadAsset',
          error: { name: 'MuxUploadError' },
        })
      },
    )

    it('throws a wait_timeout MuxUploadError when no asset appears in time', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: uploadData() }))

      const error = await rejectionOf(
        waitForUploadAsset('upload123', { pollIntervalMs: 0, timeoutMs: 0 }),
      )

      expect(error).toBeInstanceOf(MuxUploadError)
      if (!(error instanceof MuxUploadError)) throw new Error('unreachable')
      expect(error.status).toBe('wait_timeout')
      expect(error.message).toContain('upload status: waiting')
    })
  })

  describe('configuration', () => {
    it.each(['MUX_TOKEN_ID', 'MUX_TOKEN_SECRET'])(
      'throws config.notConfigured when %s is missing, without calling Mux',
      async (key) => {
        delete process.env[key]

        const error = await rejectionOf(getAsset('asset123'))

        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String((error as Error).message)).toContain(`${key} is not set`)
        expect(String((error as Error).message)).toContain('dashboard.mux.com')
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackBondFailure).not.toHaveBeenCalled()
      },
    )

    it('reads credentials at call time, so secrets set after import apply', async () => {
      delete process.env.MUX_TOKEN_ID
      await expect(getAsset('asset123')).rejects.toThrow(/MUX_TOKEN_ID is not set/)

      process.env.MUX_TOKEN_ID = 'late-id'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: assetData() }))
      await getAsset('asset123')

      expect(call().headers.get('authorization')).toBe(
        `Basic ${Buffer.from('late-id:test-token-secret').toString('base64')}`,
      )
    })

    it('accepts explicit credentials and base URL in config', async () => {
      delete process.env.MUX_TOKEN_ID
      delete process.env.MUX_TOKEN_SECRET
      process.env.MUX_BASE_URL = 'https://env.example.com/video/v1'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: assetData() }))

      await getAsset('asset123', {
        tokenId: 'cfg-id',
        tokenSecret: 'cfg-secret',
        baseUrl: 'https://proxy.example.com/mux/video/v1/',
      })

      const { url, headers } = call()
      expect(url).toBe('https://proxy.example.com/mux/video/v1/assets/asset123')
      expect(headers.get('authorization')).toBe(
        `Basic ${Buffer.from('cfg-id:cfg-secret').toString('base64')}`,
      )
    })

    it('honors MUX_BASE_URL and trims trailing slashes', async () => {
      process.env.MUX_BASE_URL = 'https://mux-proxy.example.com/video/v1//'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: assetData() }))

      await getAsset('asset123')

      expect(call().url).toBe('https://mux-proxy.example.com/video/v1/assets/asset123')
      expect(MUX_DEFAULT_BASE_URL).toBe('https://api.mux.com/video/v1')
    })

    it.each([
      'http://localhost:4010/video/v1',
      'http://127.0.0.1:4010/video/v1',
      'http://[::1]:4010',
    ])('allows the loopback http base URL %s', async (baseUrl) => {
      process.env.MUX_BASE_URL = baseUrl
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: assetData() }))

      await getAsset('asset123')

      expect(call().url).toBe(`${baseUrl}/assets/asset123`)
    })

    it.each(['http://mux-proxy.example.com/video/v1', 'ftp://api.mux.com', 'not a url'])(
      'refuses the insecure MUX_BASE_URL %s before sending credentials',
      async (baseUrl) => {
        process.env.MUX_BASE_URL = baseUrl

        await expect(getAsset('asset123')).rejects.toThrow(/MUX_BASE_URL must be an https URL/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )
  })

  describe('errors and telemetry', () => {
    it('maps a Mux JSON error to MuxApiError (status, code, body) without statusCode', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, {
          error: {
            type: 'not_found',
            messages: [
              "The requested resource either doesn't exist or you don't have access to it.",
            ],
          },
        }),
      )

      const error = await rejectionOf(getAsset('asset123'))

      expect(error).toBeInstanceOf(MuxApiError)
      if (!(error instanceof MuxApiError)) throw new Error('unreachable')
      expect(error.name).toBe('MuxApiError')
      expect(error.status).toBe(404)
      expect(error.code).toBe('not_found')
      expect(error.service).toBe('Mux API')
      expect(error.body).toEqual({
        type: 'not_found',
        messages: ["The requested resource either doesn't exist or you don't have access to it."],
      })
      expect(error.message).toBe(
        "Mux API error 404 (not_found): The requested resource either doesn't exist or you don't have access to it.",
      )
      expect((error as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect((error as { errorKey?: unknown }).errorKey).toBeUndefined()
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'getAsset',
        error: { name: 'MuxHttp404' },
      })
    })

    it('parses the rate-limit body shape ({ errors: [...] })', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(429, { errors: ['Too many requests'] }))

      const error = await rejectionOf(createAsset({ url: 'https://cdn.example.com/a.mp4' }))

      expect(error).toBeInstanceOf(MuxApiError)
      if (!(error instanceof MuxApiError)) throw new Error('unreachable')
      expect(error.code).toBeUndefined()
      expect(error.body).toEqual({ type: undefined, messages: ['Too many requests'] })
      expect(error.message).toBe('Mux API error 429: Too many requests')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'createAsset',
        error: { name: 'MuxHttp429' },
      })
    })

    it('maps a non-JSON 5xx page to MuxApiError with the raw text', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(deleteAsset('asset123'))

      expect(error).toBeInstanceOf(MuxApiError)
      if (!(error instanceof MuxApiError)) throw new Error('unreachable')
      expect(error.status).toBe(502)
      expect(error.code).toBeUndefined()
      expect(error.body).toBeUndefined()
      expect(error.message).toBe('Mux API error 502: <html>Bad Gateway</html>')
    })

    it('rethrows a network failure and reports it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)

      await expect(getAsset('asset123')).rejects.toBe(failure)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'getAsset',
        error: { name: 'MuxNetworkError' },
      })
    })

    it('reports a request timeout as MuxTimeout', async () => {
      mockFetch.mockRejectedValueOnce(
        Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        }),
      )

      await expect(getDirectUpload('upload123')).rejects.toThrow(/timeout/)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'getDirectUpload',
        error: { name: 'MuxTimeout' },
      })
    })

    it.each([
      ['no data envelope', { asset: assetData() }],
      ['an asset without a status', { data: assetData({ status: undefined }) }],
      ['an unknown status', { data: assetData({ status: 'melting' }) }],
    ])('rejects a 2xx response with %s', async (_label, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

      const error = await rejectionOf(getAsset('asset123'))

      expect(error).toBeInstanceOf(MuxInvalidResponseError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'getAsset',
        error: { name: 'MuxInvalidResponseError' },
      })
    })
  })
})
