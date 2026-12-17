/**
 * Tests for the Cloudinary image provider: the exact upload, delivery and
 * destroy requests, every core operation, cleanup, configuration, missing
 * secrets, vendor errors and telemetry. `fetch` is mocked — no network.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import type { ImageFormat, ImageProvider } from '@molecule/api-image'
import { getSecretDefinition } from '@molecule/api-secrets'

import { CloudinaryApiError } from '../errors.js'
import * as barrel from '../index.js'
import { createProvider, getSupportedFormats, provider, SUPPORTED_FORMATS } from '../provider.js'
import { imageCloudinarySecretDefinitions } from '../secrets.js'

const { mockFetch, warn } = vi.hoisted(() => ({
  mockFetch: vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(),
  warn: vi.fn(),
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}))

/** Fixed clock: Cloudinary timestamps are whole seconds. */
const NOW_MS = 1_700_000_000_000
const TIMESTAMP = '1700000000'
const SECRET = 'test-api-secret'
const INPUT = Buffer.from('fake image bytes')
const RESULT = Buffer.from('transformed image bytes')
const UPLOAD = {
  public_id: 'tmp/abc123',
  version: 1_700_000_001,
  format: 'png',
  width: 640,
  height: 480,
  bytes: 2048,
}

/**
 * Builds a JSON response.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/**
 * Builds an image response.
 * @returns A 200 response carrying `RESULT`.
 */
const imageResponse = (): Response =>
  new Response(new Uint8Array(RESULT), { status: 200, headers: { 'Content-Type': 'image/png' } })

/**
 * Queues the upload → delivery → destroy answers of a successful operation.
 * @param upload - The upload response body.
 */
const queueSuccess = (upload: Record<string, unknown> = UPLOAD): void => {
  mockFetch
    .mockResolvedValueOnce(jsonResponse(200, upload))
    .mockResolvedValueOnce(imageResponse())
    .mockResolvedValueOnce(jsonResponse(200, { result: 'ok' }))
}

/**
 * Reads one recorded fetch call.
 * @param index - Zero-based call index.
 * @returns The URL and request init.
 */
const call = (index: number): { url: string; init: RequestInit } => {
  const recorded = mockFetch.mock.calls[index]
  if (!recorded) throw new Error(`fetch call ${index} was not made`)
  return { url: String(recorded[0]), init: recorded[1] ?? {} }
}

/**
 * Reads a multipart request body.
 * @param init - The request init.
 * @returns The form data.
 */
const formOf = (init: RequestInit): FormData => {
  if (!(init.body instanceof FormData)) throw new Error('expected a FormData body')
  return init.body
}

/**
 * Reads a URL-encoded request body.
 * @param init - The request init.
 * @returns The parameters.
 */
const paramsOf = (init: RequestInit): URLSearchParams => {
  if (!(init.body instanceof URLSearchParams)) throw new Error('expected a URLSearchParams body')
  return init.body
}

/**
 * Hex request signature, computed independently of the implementation.
 * @param toSign - The sorted `key=value&…` string.
 * @param algorithm - The digest.
 * @returns The hex digest of the string plus the secret.
 */
const requestSignature = (toSign: string, algorithm: 'sha1' | 'sha256' = 'sha1'): string =>
  createHash(algorithm)
    .update(toSign + SECRET)
    .digest('hex')

/**
 * Expected signed delivery URL.
 * @param transformation - The transformation (empty for none).
 * @param extension - The delivered extension.
 * @param options - Delivery overrides.
 * @param options.base - CDN base URL.
 * @param options.type - Delivery type.
 * @param options.algorithm - Signature digest.
 * @returns The URL the provider should request.
 */
const deliveryUrl = (
  transformation: string,
  extension: string,
  {
    base = 'https://res.cloudinary.com',
    type = 'authenticated',
    algorithm = 'sha1',
  }: { base?: string; type?: string; algorithm?: 'sha1' | 'sha256' } = {},
): string => {
  const source = `${UPLOAD.public_id}.${extension}`
  const toSign = transformation ? `${transformation}/${source}` : source
  const signature = createHash(algorithm)
    .update(toSign + SECRET)
    .digest('base64url')
    .slice(0, 8)
  const parts = [base, 'demo', 'image', type, `s--${signature}--`]
  if (transformation) parts.push(transformation)
  return [...parts, `v${UPLOAD.version}`, source].join('/')
}

describe('Cloudinary image provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW_MS)
    process.env = {
      ...originalEnv,
      CLOUDINARY_CLOUD_NAME: 'demo',
      CLOUDINARY_API_KEY: '123456789012345',
      CLOUDINARY_API_SECRET: SECRET,
    }
    delete process.env.CLOUDINARY_BASE_URL
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('upload request', () => {
    it('POSTs a signed multipart upload to the image upload endpoint', async () => {
      queueSuccess()

      await createProvider().resize(INPUT, { width: 100, height: 50 })

      const { url, init } = call(0)
      expect(url).toBe('https://api.cloudinary.com/v1_1/demo/image/upload')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      const form = formOf(init)
      expect(form.get('api_key')).toBe('123456789012345')
      expect(form.get('timestamp')).toBe(TIMESTAMP)
      expect(form.get('type')).toBe('authenticated')
      expect(form.get('folder')).toBeNull()
      expect(form.get('media_metadata')).toBeNull()
      expect(form.get('signature')).toBe(
        requestSignature(`timestamp=${TIMESTAMP}&type=authenticated`),
      )
      const file = form.get('file')
      if (!(file instanceof Blob)) throw new Error('expected a file part')
      expect(Buffer.from(await file.arrayBuffer())).toEqual(INPUT)
    })

    it('sends and signs the configured folder without surrounding slashes', async () => {
      queueSuccess()

      await createProvider({ folder: '/image-processing/tmp/' }).flip(INPUT)

      const form = formOf(call(0).init)
      expect(form.get('folder')).toBe('image-processing/tmp')
      expect(form.get('signature')).toBe(
        requestSignature(`folder=image-processing/tmp&timestamp=${TIMESTAMP}&type=authenticated`),
      )
    })

    it('honors CLOUDINARY_BASE_URL for upload and destroy, trimming a trailing slash', async () => {
      process.env.CLOUDINARY_BASE_URL = 'https://api-test.example.com/'
      queueSuccess()

      await createProvider().flop(INPUT)

      expect(call(0).url).toBe('https://api-test.example.com/v1_1/demo/image/upload')
      expect(call(2).url).toBe('https://api-test.example.com/v1_1/demo/image/destroy')
    })

    it('reads the credentials on every call, never at import time', async () => {
      const cloudinary = createProvider()
      queueSuccess()
      await cloudinary.flip(INPUT)

      process.env.CLOUDINARY_API_KEY = 'rotated-key'
      queueSuccess()
      await cloudinary.flip(INPUT)

      expect(formOf(call(3).init).get('api_key')).toBe('rotated-key')
    })

    it('signs requests and URLs with SHA-256 when configured', async () => {
      queueSuccess()

      await createProvider({ signatureAlgorithm: 'sha256' }).thumbnail(INPUT, 32)

      expect(formOf(call(0).init).get('signature')).toBe(
        requestSignature(`timestamp=${TIMESTAMP}&type=authenticated`, 'sha256'),
      )
      expect(call(1).url).toBe(deliveryUrl('c_fill,h_32,w_32', 'png', { algorithm: 'sha256' }))
    })
  })

  describe('delivery', () => {
    it('downloads the result from a signed authenticated delivery URL', async () => {
      queueSuccess()

      const result = await createProvider().resize(INPUT, { width: 100, height: 50 })

      expect(call(1).url).toBe(deliveryUrl('c_fill,h_50,w_100', 'png'))
      expect(call(1).init.method).toBe('GET')
      expect(call(1).init.signal).toBeInstanceOf(AbortSignal)
      expect(result).toEqual(RESULT)
    })

    it('uses the upload delivery type and a custom CDN when configured', async () => {
      queueSuccess()

      await createProvider({
        deliveryType: 'upload',
        deliveryBaseUrl: 'https://cdn.example.com/',
      }).flip(INPUT)

      expect(formOf(call(0).init).get('type')).toBe('upload')
      expect(call(1).url).toBe(
        deliveryUrl('a_vflip', 'png', { base: 'https://cdn.example.com', type: 'upload' }),
      )
      expect(paramsOf(call(2).init).get('type')).toBe('upload')
    })

    it('omits the transformation segment when there is none', async () => {
      queueSuccess()

      await createProvider().convert(INPUT, 'webp')

      expect(call(1).url).toBe(deliveryUrl('', 'webp'))
    })
  })

  describe('operations', () => {
    it.each<[string, (cloudinary: ImageProvider) => Promise<Buffer>, string, string]>([
      ['resize', (p) => p.resize(INPUT, { width: 40 }), 'c_scale,w_40', 'png'],
      [
        'crop',
        (p) => p.crop(INPUT, { left: 10, top: 20, width: 30, height: 40 }),
        'c_crop,h_40,w_30,x_10,y_20',
        'png',
      ],
      ['convert', (p) => p.convert(INPUT, 'jpeg', 75), 'q_75', 'jpg'],
      ['thumbnail', (p) => p.thumbnail(INPUT, 64), 'c_fill,h_64,w_64', 'png'],
      ['optimize (defaults)', (p) => p.optimize(INPUT), 'q_auto', 'png'],
      [
        'optimize (all options)',
        (p) =>
          p.optimize(INPUT, {
            format: 'avif',
            quality: 60,
            stripMetadata: false,
            progressive: true,
          }),
        'fl_keep_iptc.progressive,q_60',
        'avif',
      ],
      [
        'rotate',
        (p) => p.rotate?.(INPUT, { angle: -90 }) ?? Promise.reject(new Error('no rotate')),
        'a_270',
        'png',
      ],
      ['flip', (p) => p.flip?.(INPUT) ?? Promise.reject(new Error('no flip')), 'a_vflip', 'png'],
      ['flop', (p) => p.flop?.(INPUT) ?? Promise.reject(new Error('no flop')), 'a_hflip', 'png'],
    ])('%s requests the right transformation', async (_name, run, transformation, extension) => {
      queueSuccess()

      const result = await run(createProvider())

      expect(call(1).url).toBe(deliveryUrl(transformation, extension))
      expect(result).toEqual(RESULT)
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('resize without dimensions returns a copy of the input and calls nothing', async () => {
      const result = await createProvider().resize(INPUT, {})

      expect(result).toEqual(INPUT)
      expect(result).not.toBe(INPUT)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getMetadata', () => {
    it('maps the upload response and asks for media metadata', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, {
            ...UPLOAD,
            format: 'jpg',
            semi_transparent: true,
            image_metadata: { DPI: '300' },
          }),
        )
        .mockResolvedValueOnce(jsonResponse(200, { result: 'ok' }))

      const metadata = await createProvider().getMetadata(INPUT)

      expect(metadata).toEqual({
        width: 640,
        height: 480,
        format: 'jpeg',
        size: INPUT.length,
        hasAlpha: true,
        density: 300,
      })
      const form = formOf(call(0).init)
      expect(form.get('media_metadata')).toBe('1')
      expect(form.get('signature')).toBe(
        requestSignature(`media_metadata=1&timestamp=${TIMESTAMP}&type=authenticated`),
      )
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(call(1).url).toBe('https://api.cloudinary.com/v1_1/demo/image/destroy')
    })

    it('reports no alpha and no density when Cloudinary reports none', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, { ...UPLOAD, image_metadata: { DPI: '0' } }))
        .mockResolvedValueOnce(jsonResponse(200, { result: 'ok' }))

      const metadata = await createProvider().getMetadata(INPUT)

      expect(metadata).toEqual({
        width: 640,
        height: 480,
        format: 'png',
        size: INPUT.length,
        hasAlpha: false,
      })
    })
  })

  describe('cleanup', () => {
    it('deletes the temporary upload with a signed, invalidating destroy', async () => {
      queueSuccess()

      await createProvider().flip(INPUT)

      const { url, init } = call(2)
      expect(url).toBe('https://api.cloudinary.com/v1_1/demo/image/destroy')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      const params = paramsOf(init)
      expect(params.get('public_id')).toBe('tmp/abc123')
      expect(params.get('type')).toBe('authenticated')
      expect(params.get('invalidate')).toBe('true')
      expect(params.get('timestamp')).toBe(TIMESTAMP)
      expect(params.get('api_key')).toBe('123456789012345')
      expect(params.get('signature')).toBe(
        requestSignature(
          `invalidate=true&public_id=tmp/abc123&timestamp=${TIMESTAMP}&type=authenticated`,
        ),
      )
    })

    it('keeps the upload when deleteAfterProcessing is false', async () => {
      queueSuccess()

      await createProvider({ deleteAfterProcessing: false }).flip(INPUT)

      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('still returns the result when the delete fails, logging and reporting it', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, UPLOAD))
        .mockResolvedValueOnce(imageResponse())
        .mockResolvedValueOnce(jsonResponse(500, { error: { message: 'General error' } }))

      const result = await createProvider().flip(INPUT)

      expect(result).toEqual(RESULT)
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('"tmp/abc123"'),
        expect.any(CloudinaryApiError),
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'image-cloudinary',
        operation: 'destroy',
        error: { name: 'CloudinaryHttp500' },
      })
    })

    it('deletes the upload even when the download fails', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, UPLOAD))
        .mockResolvedValueOnce(new Response('', { status: 404 }))
        .mockResolvedValueOnce(jsonResponse(200, { result: 'ok' }))

      await expect(createProvider().flip(INPUT)).rejects.toBeInstanceOf(CloudinaryApiError)

      expect(call(2).url).toBe('https://api.cloudinary.com/v1_1/demo/image/destroy')
    })
  })

  describe('vendor errors', () => {
    it('throws CloudinaryApiError on an upload 4xx and reports it per status', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, { error: { message: 'Invalid Signature abc. String to sign - x' } }),
      )

      const error: unknown = await createProvider()
        .flip(INPUT)
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(CloudinaryApiError)
      expect(error).toMatchObject({
        name: 'CloudinaryApiError',
        status: 401,
        code: undefined,
        operation: 'upload',
        body: { message: 'Invalid Signature abc. String to sign - x', code: undefined },
        message:
          'Cloudinary upload failed with HTTP 401: Invalid Signature abc. String to sign - x',
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'image-cloudinary',
        operation: 'upload',
        error: { name: 'CloudinaryHttp401' },
      })
      // Nothing was uploaded, so nothing is downloaded or deleted.
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('rejects a corrupt image with the upload 400 message', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, { error: { message: 'Invalid image file' } }),
      )

      await expect(createProvider().getMetadata(INPUT)).rejects.toThrow(
        'Cloudinary upload failed with HTTP 400: Invalid image file',
      )
    })

    it('keeps a non-JSON 5xx body in the message and passes an error code as detail', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))
      await expect(createProvider().flip(INPUT)).rejects.toMatchObject({
        status: 502,
        body: undefined,
        message: 'Cloudinary upload failed with HTTP 502: <html>Bad gateway</html>',
      })

      mockFetch.mockResolvedValueOnce(
        jsonResponse(420, { error: { message: 'Rate limit reached', code: 'rate_limited' } }),
      )
      await expect(createProvider().flip(INPUT)).rejects.toMatchObject({
        status: 420,
        code: 'rate_limited',
      })
      expect(trackBondFailure).toHaveBeenLastCalledWith({
        bond: 'image-cloudinary',
        operation: 'upload',
        error: { name: 'CloudinaryHttp420' },
        detail: 'rate_limited',
      })
    })

    it('explains a failed delivery with the X-Cld-Error header', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, UPLOAD))
        .mockResolvedValueOnce(
          new Response('', {
            status: 400,
            headers: { 'X-Cld-Error': 'Invalid width - 0' },
          }),
        )
        .mockResolvedValueOnce(jsonResponse(200, { result: 'ok' }))

      await expect(createProvider().flip(INPUT)).rejects.toMatchObject({
        status: 400,
        operation: 'deliver',
        message: 'Cloudinary deliver failed with HTTP 400: Invalid width - 0',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'image-cloudinary',
        operation: 'deliver',
        error: { name: 'CloudinaryHttp400' },
      })
    })

    it('reports a network failure on upload before rethrowing it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)

      await expect(createProvider().flip(INPUT)).rejects.toBe(failure)

      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'image-cloudinary',
        operation: 'upload',
        error: failure,
      })
    })

    it('reports a network failure on delivery and still deletes the upload', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, UPLOAD))
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(jsonResponse(200, { result: 'ok' }))

      await expect(createProvider().flip(INPUT)).rejects.toBe(failure)

      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'image-cloudinary',
        operation: 'deliver',
        error: failure,
      })
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('rejects and reports an upload response without the required fields', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { public_id: 'x' }))

      await expect(createProvider().flip(INPUT)).rejects.toThrow(
        'Cloudinary upload returned an unexpected response',
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ bond: 'image-cloudinary', operation: 'upload' }),
      )
    })
  })

  describe('missing secrets', () => {
    it.each(['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'])(
      'throws config.notConfigured when %s is unset, before any request',
      async (key) => {
        delete process.env[key]

        const error: unknown = await createProvider()
          .flip(INPUT)
          .catch((caught: unknown) => caught)

        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toContain(`${key} is not set`)
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackBondFailure).toHaveBeenCalledWith({
          bond: 'image-cloudinary',
          operation: 'upload',
          error,
        })
      },
    )
  })

  describe('validation', () => {
    it.each<[string, (cloudinary: ImageProvider) => Promise<unknown>]>([
      ['resize width 0', (p) => p.resize(INPUT, { width: 0 })],
      ['crop left -1', (p) => p.crop(INPUT, { left: -1, top: 0, width: 1, height: 1 })],
      ['convert to bmp', (p) => p.convert(INPUT, 'bmp' as ImageFormat)],
      ['thumbnail 1.5', (p) => p.thumbnail(INPUT, 1.5)],
      ['optimize quality 101', (p) => p.optimize(INPUT, { quality: 101 })],
      ['rotate 12.5', (p) => p.rotate?.(INPUT, { angle: 12.5 }) ?? Promise.resolve()],
      [
        'contain background url(x)',
        (p) => p.resize(INPUT, { width: 1, height: 1, fit: 'contain', background: 'url(x)' }),
      ],
      ['empty input', (p) => p.flip?.(Buffer.alloc(0)) ?? Promise.resolve()],
      ['empty input without dimensions', (p) => p.resize(Buffer.alloc(0), {})],
    ])('rejects %s before any request', async (_name, run) => {
      await expect(run(createProvider())).rejects.toThrow(/Cloudinary/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it.each([
      [{ deliveryType: 'private' as 'upload' }, TypeError],
      [{ signatureAlgorithm: 'md5' as 'sha1' }, TypeError],
      [{ timeoutMs: 0 }, RangeError],
      [{ timeoutMs: 1.5 }, RangeError],
      [{ deliveryBaseUrl: 'ftp://cdn.example.com' }, TypeError],
    ])('rejects the config %o', (config, errorType) => {
      expect(() => createProvider(config)).toThrow(errorType)
    })
  })

  describe('exports', () => {
    it('advertises every core format, WebP and AVIF included', () => {
      expect(SUPPORTED_FORMATS).toEqual(['jpeg', 'png', 'webp', 'avif', 'gif', 'tiff'])
      expect(getSupportedFormats()).toBe(SUPPORTED_FORMATS)
    })

    it('exposes the full ImageProvider shape on the lazy default provider', async () => {
      for (const method of [
        'resize',
        'crop',
        'convert',
        'thumbnail',
        'optimize',
        'getMetadata',
        'rotate',
        'flip',
        'flop',
      ] as const) {
        expect(provider[method]).toBeInstanceOf(Function)
      }
      queueSuccess()
      await expect(provider.thumbnail(INPUT, 16)).resolves.toEqual(RESULT)
      expect(call(1).url).toBe(deliveryUrl('c_fill,h_16,w_16', 'png'))
    })

    it('exports the public API from the barrel and keeps the HTTP client internal', () => {
      expect(barrel.createProvider).toBe(createProvider)
      expect(barrel.provider).toBe(provider)
      expect(barrel.CloudinaryApiError).toBe(CloudinaryApiError)
      expect(barrel.CLOUDINARY_DEFAULT_BASE_URL).toBe('https://api.cloudinary.com')
      expect(barrel.CLOUDINARY_DEFAULT_DELIVERY_URL).toBe('https://res.cloudinary.com')
      expect(barrel.signCloudinaryParams).toBeInstanceOf(Function)
      expect(barrel.signCloudinaryDeliveryPath).toBeInstanceOf(Function)
      expect(barrel).not.toHaveProperty('uploadImage')
      expect(barrel).not.toHaveProperty('readCredentials')
    })

    it('registers its secret definitions', () => {
      expect(imageCloudinarySecretDefinitions.map((definition) => definition.key)).toEqual([
        'CLOUDINARY_CLOUD_NAME',
        'CLOUDINARY_API_KEY',
        'CLOUDINARY_API_SECRET',
        'CLOUDINARY_BASE_URL',
      ])
      for (const definition of imageCloudinarySecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
        expect(definition.description).toMatch(/^Cloudinary [^—]+ — \S/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
      }
      expect(getSecretDefinition('CLOUDINARY_API_SECRET')?.required).toBe(true)
      expect(getSecretDefinition('CLOUDINARY_BASE_URL')?.required).toBe(false)
    })
  })
})
