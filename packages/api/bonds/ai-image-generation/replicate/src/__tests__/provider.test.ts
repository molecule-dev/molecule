import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { requireProvider, setProvider } from '@molecule/api-ai-image-generation'
import { trackBondFailure } from '@molecule/api-analytics'
import { bond, unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  createProvider,
  provider,
  REPLICATE_DEFAULT_BASE_URL,
  REPLICATE_DEFAULT_IMAGE_MODEL,
  REPLICATE_FLUX_ASPECT_RATIOS,
  ReplicateImageError,
} from '../provider.js'
import type { ReplicateInputDialect } from '../types.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockFetch = vi.fn<typeof fetch>()
const mockTrack = vi.mocked(trackBondFailure)

const TOKEN = 'r8_test_token'
const DELIVERY_URL = 'https://replicate.delivery/xezq/abc123/out-0.webp'
const VERSION_ID = 'a'.repeat(64)
const CREATE_URL = `${REPLICATE_DEFAULT_BASE_URL}/models/black-forest-labs/flux-schnell/predictions`

/** A JSON response (a fresh one per call — a body can be read only once). */
function json(body: unknown, status = 201, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/** A prediction body, succeeded with one delivery URL unless overridden. */
function prediction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pred_1',
    status: 'succeeded',
    output: [DELIVERY_URL],
    error: null,
    urls: { get: `${REPLICATE_DEFAULT_BASE_URL}/predictions/pred_1` },
    ...overrides,
  }
}

/** The URL and init of the nth fetch call. */
function call(index: number): { url: string; init: RequestInit } {
  const args = mockFetch.mock.calls[index]
  if (!args) throw new Error(`fetch call ${index} was not made`)
  return { url: String(args[0]), init: args[1] ?? {} }
}

/** The headers of the nth fetch call (the bond always sends a plain object). */
function headersOf(index: number): Record<string, string> {
  return (call(index).init.headers ?? {}) as Record<string, string>
}

/** The JSON body of the nth fetch call. */
function bodyOf(index: number): Record<string, unknown> {
  return JSON.parse(String(call(index).init.body)) as Record<string, unknown>
}

/** The `input` the nth fetch call sent. */
function inputOf(index: number): Record<string, unknown> {
  return bodyOf(index).input as Record<string, unknown>
}

/** Awaits a rejection and returns it as a ReplicateImageError. */
async function catchReplicateError(promise: Promise<unknown>): Promise<ReplicateImageError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(ReplicateImageError)
  return error as ReplicateImageError
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Replicate image generation provider', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.stubEnv('REPLICATE_API_TOKEN', TOKEN)
    vi.stubEnv('REPLICATE_IMAGE_MODEL', undefined)
    vi.stubEnv('REPLICATE_BASE_URL', undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  // =========================================================================
  // generate() — happy paths
  // =========================================================================

  describe('generate()', () => {
    it('creates a prediction on the official-model endpoint with auth and Prefer: wait', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      const result = await createProvider().generate({ prompt: 'A watercolor fox' })

      expect(result).toEqual({
        images: [{ url: DELIVERY_URL, mimeType: 'image/webp' }],
        model: REPLICATE_DEFAULT_IMAGE_MODEL,
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init } = call(0)
      expect(url).toBe(CREATE_URL)
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headersOf(0)).toEqual({
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        Prefer: 'wait',
      })
      expect(bodyOf(0)).toEqual({ input: { prompt: 'A watercolor fox' } })
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('maps n to num_outputs and size to the closest FLUX aspect ratio', async () => {
      mockFetch.mockResolvedValueOnce(
        json(prediction({ output: [DELIVERY_URL, DELIVERY_URL.replace('out-0', 'out-1')] })),
      )

      const result = await createProvider().generate({
        prompt: 'A cat',
        n: 2,
        size: '1792x1024',
        quality: 'hd',
        style: 'vivid',
        responseFormat: 'url',
      })

      expect(inputOf(0)).toEqual({ prompt: 'A cat', num_outputs: 2, aspect_ratio: '16:9' })
      expect(result.images.map((image) => image.url)).toEqual([
        DELIVERY_URL,
        DELIVERY_URL.replace('out-0', 'out-1'),
      ])
    })

    it.each([
      ['1024x1024', '1:1'],
      ['1024x1536', '2:3'],
      ['1536x1024', '3:2'],
      ['1024x1792', '9:16'],
      ['2520x1080', '21:9'],
      ['800X1000', '4:5'],
    ])('maps size %s to aspect_ratio %s', async (size, ratio) => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider().generate({ prompt: 'x', size })

      expect(inputOf(0).aspect_ratio).toBe(ratio)
      expect(REPLICATE_FLUX_ASPECT_RATIOS).toContain(ratio)
    })

    it('omits aspect_ratio for size "auto"', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider().generate({ prompt: 'x', size: 'auto' })

      expect(inputOf(0)).toEqual({ prompt: 'x' })
    })

    it('sends width/height instead of aspect_ratio in the sdxl dialect', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider({ inputDialect: 'sdxl' }).generate({ prompt: 'x', size: '768x1024' })

      expect(inputOf(0)).toEqual({ prompt: 'x', width: 768, height: 1024 })
    })

    it('merges defaultInput under the mapped inputs (mapped inputs win)', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider({ defaultInput: { go_fast: true, num_outputs: 4 } }).generate({
        prompt: 'x',
        n: 2,
      })

      expect(inputOf(0)).toEqual({ go_fast: true, num_outputs: 2, prompt: 'x' })
    })

    it('handles a single-string output and infers the MIME type from the extension', async () => {
      mockFetch.mockResolvedValueOnce(
        json(prediction({ output: 'https://replicate.delivery/xezq/abc/out-0.jpg' })),
      )

      const result = await createProvider().generate({ prompt: 'x' })

      expect(result.images).toEqual([
        { url: 'https://replicate.delivery/xezq/abc/out-0.jpg', mimeType: 'image/jpeg' },
      ])
    })

    it('returns base64 for a data: URI output without downloading anything', async () => {
      mockFetch.mockResolvedValueOnce(
        json(prediction({ output: ['data:image/png;base64,iVBORw0KGgo='] })),
      )

      const result = await createProvider().generate({ prompt: 'x' })

      expect(result.images).toEqual([{ base64: 'iVBORw0KGgo=', mimeType: 'image/png' }])
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('downloads URL outputs for responseFormat "base64" without sending the token off-origin', async () => {
      mockFetch
        .mockResolvedValueOnce(
          json(prediction({ output: ['https://replicate.delivery/x/out-0.png'] })),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
        )

      const result = await createProvider().generate({ prompt: 'x', responseFormat: 'base64' })

      expect(result.images).toEqual([{ base64: 'AQID', mimeType: 'image/png' }])
      expect(call(1).url).toBe('https://replicate.delivery/x/out-0.png')
      expect(call(1).init.method).toBe('GET')
      expect(headersOf(1)).toEqual({})
    })

    it('sends the token when downloading a file on the API origin', async () => {
      const fileUrl = `${REPLICATE_DEFAULT_BASE_URL}/files/abc`
      mockFetch
        .mockResolvedValueOnce(json(prediction({ output: [fileUrl] })))
        .mockResolvedValueOnce(
          new Response(new Uint8Array([255]), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          }),
        )

      const result = await createProvider().generate({ prompt: 'x', responseFormat: 'base64' })

      expect(result.images).toEqual([{ base64: '/w==' }])
      expect(headersOf(1)).toEqual({ Authorization: `Bearer ${TOKEN}` })
    })
  })

  // =========================================================================
  // generateImage()
  // =========================================================================

  describe('generateImage()', () => {
    it('maps Stability-style params to FLUX inputs and drops the unsupported ones', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider().generateImage({
        prompt: 'A poster',
        count: 2,
        seed: 7,
        steps: 4,
        guidanceScale: 3.5,
        width: 1600,
        height: 900,
        outputFormat: 'jpeg',
        negativePrompt: 'blurry',
        stylePreset: 'anime',
      })

      expect(inputOf(0)).toEqual({
        prompt: 'A poster',
        num_outputs: 2,
        seed: 7,
        num_inference_steps: 4,
        guidance: 3.5,
        aspect_ratio: '16:9',
        output_format: 'jpg',
      })
    })

    it('passes aspectRatio through verbatim in preference to width/height', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider().generateImage({
        prompt: 'x',
        aspectRatio: '4:5',
        width: 1600,
        height: 900,
        outputFormat: 'png',
      })

      expect(inputOf(0)).toEqual({ prompt: 'x', aspect_ratio: '4:5', output_format: 'png' })
    })

    it('maps to SDXL input names in the sdxl dialect', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider({ inputDialect: 'sdxl' }).generateImage({
        prompt: 'x',
        negativePrompt: 'blurry',
        width: 768,
        height: 1024,
        guidanceScale: 7.5,
        outputFormat: 'png',
        aspectRatio: '1:1',
      })

      expect(inputOf(0)).toEqual({
        prompt: 'x',
        negative_prompt: 'blurry',
        width: 768,
        height: 1024,
        guidance_scale: 7.5,
      })
    })

    it('echoes the seed on a single image only', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))
      const single = await createProvider().generateImage({ prompt: 'x', seed: 42 })
      expect(single.images[0].seed).toBe(42)

      mockFetch.mockResolvedValueOnce(json(prediction({ output: [DELIVERY_URL, DELIVERY_URL] })))
      const multiple = await createProvider().generateImage({ prompt: 'x', seed: 42, count: 2 })
      expect(multiple.images.every((image) => image.seed === undefined)).toBe(true)
    })

    it('reports failures under the generateImage operation', async () => {
      mockFetch.mockResolvedValueOnce(
        json(
          { title: 'Input validation failed', detail: 'num_outputs must be <= 4', status: 422 },
          422,
        ),
      )

      const error = await catchReplicateError(
        createProvider().generateImage({ prompt: 'x', count: 9 }),
      )

      expect(error.status).toBe(422)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generateImage',
        error: { name: 'ReplicateHttp422' },
        detail: 'Input validation failed',
      })
    })
  })

  // =========================================================================
  // Models
  // =========================================================================

  describe('model selection', () => {
    it('sends owner/name:version to POST /predictions with the version', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      const result = await createProvider().generate({
        prompt: 'x',
        model: `stability-ai/sdxl:${VERSION_ID}`,
      })

      expect(call(0).url).toBe(`${REPLICATE_DEFAULT_BASE_URL}/predictions`)
      expect(bodyOf(0)).toEqual({ version: VERSION_ID, input: { prompt: 'x' } })
      expect(result.model).toBe(`stability-ai/sdxl:${VERSION_ID}`)
    })

    it('accepts a bare 64-character version id', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider().generate({ prompt: 'x', model: VERSION_ID })

      expect(call(0).url).toBe(`${REPLICATE_DEFAULT_BASE_URL}/predictions`)
      expect(bodyOf(0).version).toBe(VERSION_ID)
    })

    it('reads REPLICATE_IMAGE_MODEL at call time, below defaultModel and the call model', async () => {
      const replicate = createProvider()
      vi.stubEnv('REPLICATE_IMAGE_MODEL', 'black-forest-labs/flux-dev')
      mockFetch.mockImplementation(async () => json(prediction()))

      const fromEnv = await replicate.generate({ prompt: 'x' })
      await createProvider({ defaultModel: 'recraft-ai/recraft-v3' }).generate({ prompt: 'x' })
      await replicate.generate({ prompt: 'x', model: 'ideogram-ai/ideogram-v2' })

      expect(fromEnv.model).toBe('black-forest-labs/flux-dev')
      expect(call(0).url).toBe(
        `${REPLICATE_DEFAULT_BASE_URL}/models/black-forest-labs/flux-dev/predictions`,
      )
      expect(call(1).url).toBe(
        `${REPLICATE_DEFAULT_BASE_URL}/models/recraft-ai/recraft-v3/predictions`,
      )
      expect(call(2).url).toBe(
        `${REPLICATE_DEFAULT_BASE_URL}/models/ideogram-ai/ideogram-v2/predictions`,
      )
    })

    it('rejects a malformed model id before any request and reports it', async () => {
      await expect(
        createProvider().generate({ prompt: 'x', model: 'not a model' }),
      ).rejects.toThrow(TypeError)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generate',
        error: { name: 'ReplicateError' },
      })
    })
  })

  // =========================================================================
  // Polling
  // =========================================================================

  describe('polling', () => {
    it('polls GET /predictions/{id} until the prediction succeeds', async () => {
      mockFetch
        .mockResolvedValueOnce(json(prediction({ status: 'starting', output: null })))
        .mockResolvedValueOnce(json(prediction({ status: 'processing', output: null }), 200))
        .mockResolvedValueOnce(json(prediction(), 200))

      const result = await createProvider({ pollIntervalMs: 0 }).generate({ prompt: 'x' })

      expect(result.images).toEqual([{ url: DELIVERY_URL, mimeType: 'image/webp' }])
      expect(mockFetch).toHaveBeenCalledTimes(3)
      for (const index of [1, 2]) {
        expect(call(index).url).toBe(`${REPLICATE_DEFAULT_BASE_URL}/predictions/pred_1`)
        expect(call(index).init.method).toBe('GET')
        expect(headersOf(index)).toEqual({ Authorization: `Bearer ${TOKEN}` })
      }
    })

    it('polls through rate limits, server errors and dropped connections', async () => {
      mockFetch
        .mockResolvedValueOnce(json(prediction({ status: 'starting', output: null })))
        .mockResolvedValueOnce(new Response('bad gateway', { status: 503 }))
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(json({ detail: 'Request was throttled.' }, 429))
        .mockResolvedValueOnce(json(prediction(), 200))

      const result = await createProvider({ pollIntervalMs: 0 }).generate({ prompt: 'x' })

      expect(result.images).toHaveLength(1)
      expect(mockFetch).toHaveBeenCalledTimes(5)
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('fails on a non-transient poll error', async () => {
      mockFetch
        .mockResolvedValueOnce(json(prediction({ status: 'starting', output: null })))
        .mockResolvedValueOnce(json({ title: 'Not found', detail: 'Not found.', status: 404 }, 404))

      const error = await catchReplicateError(
        createProvider({ pollIntervalMs: 0 }).generate({ prompt: 'x' }),
      )

      expect(error.reason).toBe('http')
      expect(error.status).toBe(404)
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ReplicateHttp404' } }),
      )
    })

    it('throws prediction_failed with the model error when the prediction fails', async () => {
      mockFetch.mockResolvedValueOnce(
        json(prediction({ status: 'failed', output: null, error: 'NSFW content detected.' })),
      )

      const error = await catchReplicateError(createProvider().generate({ prompt: 'x' }))

      expect(error.reason).toBe('prediction_failed')
      expect(error.status).toBe(502)
      expect(error.predictionId).toBe('pred_1')
      expect(error.message).toContain('NSFW content detected.')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generate',
        error: { name: 'ReplicatePredictionFailed' },
      })
    })

    it.each(['canceled', 'aborted'])(
      'throws prediction_canceled when a poll reports %s',
      async (status) => {
        mockFetch
          .mockResolvedValueOnce(json(prediction({ status: 'processing', output: null })))
          .mockResolvedValueOnce(json(prediction({ status, output: null }), 200))

        const error = await catchReplicateError(
          createProvider({ pollIntervalMs: 0 }).generate({ prompt: 'x' }),
        )

        expect(error.reason).toBe('prediction_canceled')
        expect(error.message).toContain(status)
        expect(mockTrack).toHaveBeenCalledWith(
          expect.objectContaining({ error: { name: 'ReplicatePredictionCanceled' } }),
        )
      },
    )

    it('cancels a prediction still running at the deadline and throws a timeout', async () => {
      mockFetch.mockImplementation(async (input) => {
        const url = String(input)
        if (url.endsWith('/cancel')) return json(prediction({ status: 'canceled' }), 200)
        if (url.endsWith('/predictions/pred_1')) {
          return json(prediction({ status: 'processing', output: null }), 200)
        }
        return json(prediction({ status: 'starting', output: null }))
      })

      const error = await catchReplicateError(
        createProvider({ timeoutMs: 80, pollIntervalMs: 10 }).generate({ prompt: 'x' }),
      )

      expect(error.reason).toBe('timeout')
      expect(error.status).toBe(0)
      expect(error.predictionId).toBe('pred_1')
      expect(headersOf(0).Prefer).toBe('wait=1')
      const cancel = mockFetch.mock.calls.findIndex(([input]) => String(input).endsWith('/cancel'))
      expect(call(cancel).url).toBe(`${REPLICATE_DEFAULT_BASE_URL}/predictions/pred_1/cancel`)
      expect(call(cancel).init.method).toBe('POST')
      expect(headersOf(cancel)).toEqual({ Authorization: `Bearer ${TOKEN}` })
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generate',
        error: { name: 'ReplicateTimeout' },
      })
    })

    it('logs a warning when the timed-out prediction cannot be canceled', async () => {
      const warn = vi.fn()
      bond('logger', { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() })
      try {
        mockFetch.mockImplementation(async (input) => {
          const url = String(input)
          if (url.endsWith('/cancel')) throw new TypeError('fetch failed')
          return json(prediction({ status: 'processing', output: null }), 200)
        })

        const error = await catchReplicateError(
          createProvider({ timeoutMs: 40, pollIntervalMs: 10 }).generate({ prompt: 'x' }),
        )

        expect(error.reason).toBe('timeout')
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('could not cancel timed-out prediction pred_1'),
          expect.objectContaining({ reason: 'network', cause: expect.any(TypeError) }),
        )
      } finally {
        unbond('logger')
      }
    })

    it('logs a warning when the cancel request is refused', async () => {
      const warn = vi.fn()
      bond('logger', { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() })
      try {
        mockFetch.mockImplementation(async (input) => {
          const url = String(input)
          if (url.endsWith('/cancel')) return new Response('nope', { status: 500 })
          return json(prediction({ status: 'processing', output: null }), 200)
        })

        await catchReplicateError(
          createProvider({ timeoutMs: 40, pollIntervalMs: 10 }).generate({ prompt: 'x' }),
        )

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('answered HTTP 500'))
      } finally {
        unbond('logger')
      }
    })

    it('asks Replicate to wait no longer than the remaining budget', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider({ timeoutMs: 30_000 }).generate({ prompt: 'x' })

      expect(headersOf(0).Prefer).toBe('wait=29')
    })
  })

  // =========================================================================
  // Errors and telemetry
  // =========================================================================

  describe('vendor errors', () => {
    it('throws ReplicateImageError with status, code and body on a 4xx, and tracks it', async () => {
      mockFetch.mockResolvedValueOnce(
        json(
          {
            title: 'Unauthenticated',
            detail: 'You did not pass a valid authentication token',
            status: 401,
          },
          401,
        ),
      )

      const error = await catchReplicateError(createProvider().generate({ prompt: 'x' }))

      expect(error.name).toBe('ReplicateImageError')
      expect(error.status).toBe(401)
      expect(error.code).toBe('Unauthenticated')
      expect(error.reason).toBe('http')
      expect(error.body).toEqual({
        title: 'Unauthenticated',
        detail: 'You did not pass a valid authentication token',
        status: 401,
      })
      expect(error.message).toBe(
        'Replicate API error 401 (Unauthenticated): You did not pass a valid authentication token',
      )
      expect('statusCode' in error).toBe(false)
      expect('errorKey' in error).toBe(false)
      expect(mockTrack).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generate',
        error: { name: 'ReplicateHttp401' },
        detail: 'Unauthenticated',
      })
    })

    it('uses the raw text of a non-JSON 5xx and does not retry it', async () => {
      mockFetch.mockResolvedValueOnce(new Response('upstream exploded', { status: 500 }))

      const error = await catchReplicateError(createProvider().generate({ prompt: 'x' }))

      expect(error.status).toBe(500)
      expect(error.body).toBeUndefined()
      expect(error.code).toBeUndefined()
      expect(error.message).toBe('Replicate API error 500: upstream exploded')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generate',
        error: { name: 'ReplicateHttp500' },
      })
    })

    it('retries a rate-limited create, honoring Retry-After', async () => {
      mockFetch
        .mockResolvedValueOnce(
          json({ detail: 'Request was throttled.' }, 429, { 'retry-after': '0' }),
        )
        .mockResolvedValueOnce(json(prediction()))

      const result = await createProvider().generate({ prompt: 'x' })

      expect(result.images).toHaveLength(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(call(1).url).toBe(CREATE_URL)
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('backs off exponentially on a 429 without Retry-After', async () => {
      vi.useFakeTimers()
      mockFetch
        .mockResolvedValueOnce(json({ detail: 'Request was throttled.' }, 429))
        .mockResolvedValueOnce(json(prediction()))

      const pending = createProvider().generate({ prompt: 'x' })
      await vi.advanceTimersByTimeAsync(999)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      await expect(pending).resolves.toMatchObject({ images: [{ url: DELIVERY_URL }] })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('gives up after two create retries on a persistent 429', async () => {
      mockFetch.mockImplementation(async () =>
        json({ detail: 'Request was throttled.' }, 429, { 'retry-after': '0' }),
      )

      const error = await catchReplicateError(createProvider().generate({ prompt: 'x' }))

      expect(error.status).toBe(429)
      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ReplicateHttp429' } }),
      )
    })

    it('wraps a network failure as reason "network" and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await catchReplicateError(createProvider().generate({ prompt: 'x' }))

      expect(error.reason).toBe('network')
      expect(error.status).toBe(0)
      expect(error.cause).toBe(cause)
      expect(error.message).toContain(CREATE_URL)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generate',
        error: { name: 'ReplicateNetworkError' },
      })
    })

    it('throws invalid_output for a 2xx answer that is not a prediction', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>gateway</html>', { status: 200 }))

      const error = await catchReplicateError(createProvider().generate({ prompt: 'x' }))

      expect(error.reason).toBe('invalid_output')
      expect(error.status).toBe(502)
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'ReplicateInvalidOutput' } }),
      )
    })

    it.each([[null], [[]], [['not a url']], [{ image: DELIVERY_URL }]])(
      'throws invalid_output when a succeeded prediction has no image URL (output %j)',
      async (output) => {
        mockFetch.mockResolvedValueOnce(json(prediction({ output })))

        const error = await catchReplicateError(createProvider().generate({ prompt: 'x' }))

        expect(error.reason).toBe('invalid_output')
        expect(error.predictionId).toBe('pred_1')
      },
    )

    it('throws download_failed when an output file cannot be downloaded', async () => {
      mockFetch
        .mockResolvedValueOnce(json(prediction()))
        .mockResolvedValueOnce(new Response('gone', { status: 404 }))

      const error = await catchReplicateError(
        createProvider().generate({ prompt: 'x', responseFormat: 'base64' }),
      )

      expect(error.status).toBe(404)
      expect(error.code).toBe('download_failed')
      expect(error.predictionId).toBe('pred_1')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-image-generation-replicate',
        operation: 'generate',
        error: { name: 'ReplicateHttp404' },
        detail: 'download_failed',
      })
    })
  })

  // =========================================================================
  // Configuration
  // =========================================================================

  describe('configuration', () => {
    it.each([[undefined], ['   ']])(
      'throws the tagged config.notConfigured error when REPLICATE_API_TOKEN is %j',
      async (token) => {
        vi.stubEnv('REPLICATE_API_TOKEN', token)

        await expect(createProvider().generate({ prompt: 'x' })).rejects.toMatchObject({
          statusCode: 503,
          errorKey: 'config.notConfigured',
          message: expect.stringContaining('REPLICATE_API_TOKEN'),
        })
        expect(mockFetch).not.toHaveBeenCalled()
        expect(mockTrack).toHaveBeenCalledWith({
          bond: 'ai-image-generation-replicate',
          operation: 'generate',
          error: { name: 'ReplicateError' },
        })
      },
    )

    it('reads the token on every call, never at import time', async () => {
      const replicate = createProvider()
      mockFetch.mockImplementation(async () => json(prediction()))

      vi.stubEnv('REPLICATE_API_TOKEN', 'r8_first')
      await replicate.generate({ prompt: 'x' })
      vi.stubEnv('REPLICATE_API_TOKEN', 'r8_second')
      await replicate.generate({ prompt: 'x' })

      expect(headersOf(0).Authorization).toBe('Bearer r8_first')
      expect(headersOf(1).Authorization).toBe('Bearer r8_second')
    })

    it('prefers a configured apiKey over the env var', async () => {
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider({ apiKey: 'r8_config' }).generate({ prompt: 'x' })

      expect(headersOf(0).Authorization).toBe('Bearer r8_config')
    })

    it('honors REPLICATE_BASE_URL (trailing slash trimmed) for create and poll', async () => {
      vi.stubEnv('REPLICATE_BASE_URL', 'https://proxy.example.com/replicate/v1/')
      mockFetch
        .mockResolvedValueOnce(json(prediction({ status: 'starting', output: null })))
        .mockResolvedValueOnce(json(prediction(), 200))

      await createProvider({ pollIntervalMs: 0 }).generate({ prompt: 'x' })

      expect(call(0).url).toBe(
        'https://proxy.example.com/replicate/v1/models/black-forest-labs/flux-schnell/predictions',
      )
      expect(call(1).url).toBe('https://proxy.example.com/replicate/v1/predictions/pred_1')
    })

    it('prefers a configured baseUrl over REPLICATE_BASE_URL', async () => {
      vi.stubEnv('REPLICATE_BASE_URL', 'https://env.example.com/v1')
      mockFetch.mockResolvedValueOnce(json(prediction()))

      await createProvider({ baseUrl: 'https://config.example.com/v1' }).generate({ prompt: 'x' })

      expect(call(0).url).toBe(
        'https://config.example.com/v1/models/black-forest-labs/flux-schnell/predictions',
      )
    })

    it('rejects invalid static options at construction', () => {
      const dialect: string = 'dalle'
      expect(() => createProvider({ inputDialect: dialect as ReplicateInputDialect })).toThrow(
        TypeError,
      )
      expect(() => createProvider({ timeoutMs: 0 })).toThrow(TypeError)
      expect(() => createProvider({ timeoutMs: Number.NaN })).toThrow(TypeError)
      expect(() => createProvider({ pollIntervalMs: -1 })).toThrow(TypeError)
    })
  })

  // =========================================================================
  // Param validation
  // =========================================================================

  describe('param validation', () => {
    it.each([
      ['an empty prompt', { prompt: '' }],
      ['a blank prompt', { prompt: '   ' }],
      ['n = 0', { prompt: 'x', n: 0 }],
      ['a fractional n', { prompt: 'x', n: 1.5 }],
      ['a malformed size', { prompt: 'x', size: 'big' }],
      ['a zero size', { prompt: 'x', size: '0x512' }],
    ])('generate() rejects %s with a TypeError before any request', async (_label, params) => {
      await expect(createProvider().generate(params)).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it.each([
      ['a fractional seed', { prompt: 'x', seed: 1.5 }],
      ['steps = 0', { prompt: 'x', steps: 0 }],
      ['a negative width', { prompt: 'x', width: -1 }],
      ['a NaN guidanceScale', { prompt: 'x', guidanceScale: Number.NaN }],
      ['count = 0', { prompt: 'x', count: 0 }],
    ])('generateImage() rejects %s with a TypeError before any request', async (_label, params) => {
      await expect(createProvider().generateImage(params)).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // Exports
  // =========================================================================

  describe('exports', () => {
    it('exports a typed default provider with generate and generateImage only', () => {
      expect(provider.name).toBe('replicate')
      expect(typeof provider.generate).toBe('function')
      expect(typeof provider.generateImage).toBe('function')
      expect(provider.edit).toBeUndefined()
      expect(provider.imageToImage).toBeUndefined()
      expect(provider.upscale).toBeUndefined()
      expect(createProvider()).not.toBe(provider)
    })

    it('exports the vendor defaults', () => {
      expect(REPLICATE_DEFAULT_BASE_URL).toBe('https://api.replicate.com/v1')
      expect(REPLICATE_DEFAULT_IMAGE_MODEL).toBe('black-forest-labs/flux-schnell')
    })

    it('wires into the core accessor', async () => {
      try {
        setProvider(provider)
        expect(requireProvider()).toBe(provider)
        mockFetch.mockResolvedValueOnce(json(prediction()))
        await expect(requireProvider().generate({ prompt: 'x' })).resolves.toMatchObject({
          model: REPLICATE_DEFAULT_IMAGE_MODEL,
        })
      } finally {
        unbond('ai-image-generation')
      }
    })

    it('registers its secrets when provider.js is imported directly', () => {
      expect(getSecretDefinition('REPLICATE_API_TOKEN')).toMatchObject({ required: true })
    })

    it('builds a plain Error subclass', () => {
      const error = new ReplicateImageError('boom', 418, { reason: 'http', code: 'teapot' })
      expect(error).toBeInstanceOf(Error)
      expect(error.name).toBe('ReplicateImageError')
      expect(error.status).toBe(418)
      expect(error.code).toBe('teapot')
      expect(error.body).toBeUndefined()
      expect(error.predictionId).toBeUndefined()
      expect(error.cause).toBeUndefined()
    })
  })
})
