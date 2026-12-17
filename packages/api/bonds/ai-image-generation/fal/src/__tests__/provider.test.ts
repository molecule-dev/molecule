/**
 * Tests for the fal.ai image generation provider: request mapping, output
 * normalization, configuration, errors and failure telemetry (sync mode).
 * Queue mode is covered in `queue.test.ts`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { requireProvider, setProvider } from '@molecule/api-ai-image-generation'
import { trackBondFailure } from '@molecule/api-analytics'
import { bond, unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  FAL_DEFAULT_BASE_URL,
  FAL_DEFAULT_EDIT_MODEL,
  FAL_DEFAULT_IMAGE_TO_IMAGE_MODEL,
  FAL_DEFAULT_INPAINT_MODEL,
  FAL_DEFAULT_MODEL,
  FAL_DEFAULT_QUEUE_BASE_URL,
  FAL_DEFAULT_UPSCALE_MODEL,
} from '../defaults.js'
import { FalImageError } from '../errors.js'
import * as barrel from '../index.js'
import { createProvider, provider } from '../provider.js'
import { aiImageGenerationFalSecretDefinitions } from '../secrets.js'
import type { FalImageGenerationConfig } from '../types.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

const TEST_KEY = 'test-key-id:test-key-secret'
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 ', 'latin1'),
])
const GIF_BYTES = Buffer.from('GIF89a\u0001\u0000', 'latin1')

/**
 * Builds a JSON `Response` the way fal answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * A FLUX-shaped output with one image.
 * @param overrides - Fields to replace.
 * @returns The output object.
 */
const fluxOutput = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  images: [
    {
      url: 'https://v3.fal.media/files/rabbit/fox.jpg',
      width: 1024,
      height: 768,
      content_type: 'image/jpeg',
    },
  ],
  timings: { inference: 0.41 },
  seed: 42,
  has_nsfw_concepts: [false],
  prompt: 'A fox',
  ...overrides,
})

/**
 * Reads one recorded fetch call.
 * @param index - The call index.
 * @returns The URL, init, headers and parsed JSON body of the call.
 */
const fetchCall = (
  index = 0,
): {
  url: string
  init: RequestInit | undefined
  headers: Headers
  body: Record<string, unknown> | undefined
} => {
  const recorded = mockFetch.mock.calls[index]
  if (!recorded) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = recorded
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body:
      init?.body === undefined
        ? undefined
        : (JSON.parse(String(init.body)) as Record<string, unknown>),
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

describe('fal image generation provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv, FAL_KEY: TEST_KEY }
    delete process.env.FAL_BASE_URL
    delete process.env.FAL_IMAGE_MODEL
    bond('logger', logger)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
    unbond('logger')
  })

  describe('exports', () => {
    it('exports a typed provider with every core operation', () => {
      expect(provider.name).toBe('fal')
      expect(typeof provider.generate).toBe('function')
      expect(typeof provider.generateImage).toBe('function')
      expect(typeof provider.imageToImage).toBe('function')
      expect(typeof provider.edit).toBe('function')
      expect(typeof provider.upscale).toBe('function')
    })

    it('createProvider returns an independent provider of the same shape', () => {
      const created = createProvider({ mode: 'queue' })
      expect(created).not.toBe(provider)
      expect(created.name).toBe('fal')
      expect(typeof created.upscale).toBe('function')
    })

    it('exports the public surface from the barrel, but not the internal transport', () => {
      expect(barrel.provider).toBe(provider)
      expect(barrel.createProvider).toBe(createProvider)
      expect(barrel.FalImageError).toBe(FalImageError)
      expect(barrel.aiImageGenerationFalSecretDefinitions).toBe(
        aiImageGenerationFalSecretDefinitions,
      )
      expect(barrel.FAL_DEFAULT_BASE_URL).toBe('https://fal.run')
      expect(barrel.FAL_DEFAULT_QUEUE_BASE_URL).toBe('https://queue.fal.run')
      expect(barrel.FAL_DEFAULT_MODEL).toBe('fal-ai/flux/schnell')
      expect(Object.keys(barrel)).not.toContain('runFal')
    })

    it('wires into the core accessor', () => {
      setProvider(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('reads nothing at construction — safe to create before FAL_KEY is set', () => {
      delete process.env.FAL_KEY
      expect(() => createProvider()).not.toThrow()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('secrets', () => {
    it('registers FAL_KEY (required) plus the optional model and base URL', () => {
      expect(aiImageGenerationFalSecretDefinitions.map((definition) => definition.key)).toEqual([
        'FAL_KEY',
        'FAL_IMAGE_MODEL',
        'FAL_BASE_URL',
      ])
      expect(getSecretDefinition('FAL_KEY')).toMatchObject({
        required: true,
        helpUrl: 'https://fal.ai/dashboard/keys',
      })
      expect(getSecretDefinition('FAL_IMAGE_MODEL')?.required).toBe(false)
      expect(getSecretDefinition('FAL_BASE_URL')?.required).toBe(false)
    })

    it('writes every description as "<Label> — <instructions>"', () => {
      for (const definition of aiImageGenerationFalSecretDefinitions) {
        expect(definition.description).toMatch(/^\S.* — \S/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
      }
    })
  })

  describe('generate()', () => {
    it('POSTs the prompt to fal.run with Key auth and normalizes the image', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      const result = await provider.generate({ prompt: 'A fox' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const request = fetchCall()
      expect(request.url).toBe(`${FAL_DEFAULT_BASE_URL}/${FAL_DEFAULT_MODEL}`)
      expect(request.init?.method).toBe('POST')
      expect(request.init?.redirect).toBe('error')
      expect(request.init?.signal).toBeInstanceOf(AbortSignal)
      expect(request.headers.get('authorization')).toBe(`Key ${TEST_KEY}`)
      expect(request.headers.get('content-type')).toBe('application/json')
      expect(request.headers.get('accept')).toBe('application/json')
      expect(request.body).toEqual({ prompt: 'A fox' })
      expect(result).toEqual({
        images: [
          { url: 'https://v3.fal.media/files/rabbit/fox.jpg', mimeType: 'image/jpeg', seed: 42 },
        ],
        model: FAL_DEFAULT_MODEL,
      })
    })

    it('maps size, n and base64 to image_size, num_images and sync_mode; drops quality/style', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      await provider.generate({
        prompt: 'A fox',
        size: '1024x768',
        n: 2,
        responseFormat: 'base64',
        quality: 'hd',
        style: 'vivid',
      })

      expect(fetchCall().body).toEqual({
        prompt: 'A fox',
        image_size: { width: 1024, height: 768 },
        num_images: 2,
        sync_mode: true,
      })
    })

    it('passes fal size presets through and omits "auto"', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      await provider.generate({ prompt: 'A fox', size: 'landscape_16_9' })
      await provider.generate({ prompt: 'A fox', size: 'auto' })

      expect(fetchCall(0).body).toEqual({ prompt: 'A fox', image_size: 'landscape_16_9' })
      expect(fetchCall(1).body).toEqual({ prompt: 'A fox' })
    })

    it('refuses a malformed size or count before any request', async () => {
      await expect(provider.generate({ prompt: 'A fox', size: 'big' })).rejects.toThrow(TypeError)
      await expect(provider.generate({ prompt: 'A fox', size: '0x512' })).rejects.toThrow(
        RangeError,
      )
      await expect(provider.generate({ prompt: 'A fox', n: 0 })).rejects.toThrow(RangeError)
      await expect(provider.generate({ prompt: 'A fox', n: 1.5 })).rejects.toThrow(RangeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('returns sync_mode data URIs as base64 with their MIME type', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          fluxOutput({
            images: [{ url: 'data:image/png;base64,iVBORw0KGgo=', content_type: 'image/jpeg' }],
          }),
        ),
      )

      const { images } = await provider.generate({ prompt: 'A fox', responseFormat: 'base64' })

      expect(images).toEqual([{ base64: 'iVBORw0KGgo=', mimeType: 'image/png', seed: 42 }])
    })

    it('reports a rewritten prompt as revisedPrompt and stamps the seed on every image', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          fluxOutput({
            images: [
              { url: 'https://v3.fal.media/a.jpg', content_type: 'image/jpeg' },
              { url: 'https://v3.fal.media/b.jpg' },
            ],
            has_nsfw_concepts: [false, false],
            prompt: 'A red fox in a misty forest, golden hour',
            seed: 7,
          }),
        ),
      )

      const { images } = await provider.generate({ prompt: 'A fox', n: 2 })

      expect(images).toEqual([
        {
          url: 'https://v3.fal.media/a.jpg',
          mimeType: 'image/jpeg',
          seed: 7,
          revisedPrompt: 'A red fox in a misty forest, golden hour',
        },
        {
          url: 'https://v3.fal.media/b.jpg',
          seed: 7,
          revisedPrompt: 'A red fox in a misty forest, golden hour',
        },
      ])
    })

    it('uses params.model, then config.defaultModel, then FAL_IMAGE_MODEL read at call time', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, fluxOutput()))
      const fromEnv = createProvider()
      process.env.FAL_IMAGE_MODEL = 'fal-ai/flux/dev'

      await fromEnv.generate({ prompt: 'A fox' })
      await createProvider({ defaultModel: 'fal-ai/flux-pro/v1.1' }).generate({ prompt: 'A fox' })
      const result = await fromEnv.generate({ prompt: 'A fox', model: ' fal-ai/flux-lora ' })

      expect(fetchCall(0).url).toBe('https://fal.run/fal-ai/flux/dev')
      expect(fetchCall(1).url).toBe('https://fal.run/fal-ai/flux-pro/v1.1')
      expect(fetchCall(2).url).toBe('https://fal.run/fal-ai/flux-lora')
      expect(result.model).toBe('fal-ai/flux-lora')
    })

    it.each(['flux', '../etc/passwd', 'fal-ai/../admin', 'fal-ai/flux?x=1', 'fal-ai//flux', ''])(
      'refuses the malformed endpoint id %j before any request',
      async (model) => {
        await expect(provider.generate({ prompt: 'A fox', model })).rejects.toThrow(TypeError)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('merges defaultInput under the mapped fields', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      await createProvider({
        defaultInput: { acceleration: 'high', prompt: 'overridden', num_images: 3 },
      }).generate({ prompt: 'A fox', n: 1 })

      expect(fetchCall().body).toEqual({ acceleration: 'high', prompt: 'A fox', num_images: 1 })
    })
  })

  describe('configuration', () => {
    it('throws the tagged config.notConfigured error when FAL_KEY is missing', async () => {
      delete process.env.FAL_KEY

      const error = await rejectionOf(provider.generate({ prompt: 'A fox' }))

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String((error as Error).message)).toContain('FAL_KEY is not set')
      expect(String((error as Error).message)).toContain('https://fal.ai/dashboard/keys')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats a blank FAL_KEY as missing', async () => {
      process.env.FAL_KEY = '   '

      await expect(provider.generate({ prompt: 'A fox' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
    })

    it('reads FAL_KEY lazily and prefers config.apiKey', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, fluxOutput()))
      delete process.env.FAL_KEY
      const lazy = createProvider()
      process.env.FAL_KEY = 'late-id:late-secret'

      await lazy.generate({ prompt: 'A fox' })
      await createProvider({ apiKey: 'cfg-id:cfg-secret' }).generate({ prompt: 'A fox' })

      expect(fetchCall(0).headers.get('authorization')).toBe('Key late-id:late-secret')
      expect(fetchCall(1).headers.get('authorization')).toBe('Key cfg-id:cfg-secret')
    })

    it('honours FAL_BASE_URL (trailing slash stripped) and prefers config.baseUrl', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, fluxOutput()))
      process.env.FAL_BASE_URL = 'https://proxy.example.com/fal/'

      await provider.generate({ prompt: 'A fox' })
      await createProvider({ baseUrl: 'http://localhost:8787' }).generate({ prompt: 'A fox' })

      expect(fetchCall(0).url).toBe('https://proxy.example.com/fal/fal-ai/flux/schnell')
      expect(fetchCall(1).url).toBe('http://localhost:8787/fal-ai/flux/schnell')
    })

    it('refuses a base URL that is not absolute http(s), naming the setting', async () => {
      process.env.FAL_BASE_URL = 'ftp://fal.example.com'
      await expect(provider.generate({ prompt: 'A fox' })).rejects.toThrow(/FAL_BASE_URL/)

      await expect(
        createProvider({ baseUrl: 'not a url' }).generate({ prompt: 'A fox' }),
      ).rejects.toThrow(/baseUrl must be an absolute http\(s\) URL/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses invalid numeric settings and modes', async () => {
      const badMode: FalImageGenerationConfig = {}
      Object.assign(badMode, { mode: 'fast' })

      await expect(createProvider(badMode).generate({ prompt: 'A fox' })).rejects.toThrow(
        /"mode" must be 'sync' or 'queue'/,
      )
      await expect(createProvider({ timeoutMs: 0 }).generate({ prompt: 'A fox' })).rejects.toThrow(
        RangeError,
      )
      await expect(
        createProvider({ maxRetries: -1 }).generate({ prompt: 'A fox' }),
      ).rejects.toThrow(RangeError)
      await expect(
        createProvider({ pollIntervalMs: 1.5 }).generate({ prompt: 'A fox' }),
      ).rejects.toThrow(RangeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('generateImage()', () => {
    it('maps the Stability-style params onto fal inputs', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      const result = await provider.generateImage({
        prompt: 'A fox',
        negativePrompt: 'blurry',
        width: 768,
        height: 1024,
        count: 2,
        seed: 1234,
        guidanceScale: 4.5,
        steps: 8,
        outputFormat: 'png',
        stylePreset: 'anime',
      })

      expect(fetchCall().url).toBe(`${FAL_DEFAULT_BASE_URL}/${FAL_DEFAULT_MODEL}`)
      expect(fetchCall().body).toEqual({
        prompt: 'A fox',
        negative_prompt: 'blurry',
        image_size: { width: 768, height: 1024 },
        num_images: 2,
        seed: 1234,
        guidance_scale: 4.5,
        num_inference_steps: 8,
        output_format: 'png',
      })
      expect(result.model).toBe(FAL_DEFAULT_MODEL)
    })

    it.each([
      ['16:9', { width: 1024, height: 576 }],
      ['9:16', { width: 576, height: 1024 }],
      ['4:3', { width: 1024, height: 768 }],
      ['1:1', { width: 1024, height: 1024 }],
      ['3:2', { width: 1024, height: 688 }],
    ])('derives image_size from aspectRatio %s', async (aspectRatio, imageSize) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      await provider.generateImage({ prompt: 'A fox', aspectRatio })

      expect(fetchCall().body).toEqual({ prompt: 'A fox', image_size: imageSize })
    })

    it('refuses a lone width/height or a malformed aspect ratio before any request', async () => {
      await expect(provider.generateImage({ prompt: 'A fox', width: 512 })).rejects.toThrow(
        /both "width" and "height"/,
      )
      await expect(
        provider.generateImage({ prompt: 'A fox', aspectRatio: 'wide' }),
      ).rejects.toThrow(/"aspectRatio" must look like "16:9"/)
      await expect(provider.generateImage({ prompt: 'A fox', aspectRatio: '0:9' })).rejects.toThrow(
        TypeError,
      )
      await expect(
        provider.generateImage({ prompt: 'A fox', width: 512, height: -1 }),
      ).rejects.toThrow(RangeError)
      await expect(provider.generateImage({ prompt: 'A fox', count: 0 })).rejects.toThrow(
        RangeError,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('imageToImage()', () => {
    it('sends the image as a data URI with strength to the image-to-image endpoint', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))
      process.env.FAL_IMAGE_MODEL = 'fal-ai/flux/dev'

      const result = await provider.imageToImage({
        prompt: 'A fox',
        image: PNG_BYTES,
        strength: 0.6,
        steps: 30,
      })

      expect(fetchCall().url).toBe(`${FAL_DEFAULT_BASE_URL}/${FAL_DEFAULT_IMAGE_TO_IMAGE_MODEL}`)
      expect(fetchCall().body).toEqual({
        prompt: 'A fox',
        num_inference_steps: 30,
        image_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
        strength: 0.6,
      })
      expect(result.model).toBe(FAL_DEFAULT_IMAGE_TO_IMAGE_MODEL)
    })

    it('sniffs JPEG, WebP and GIF bytes, and passes URLs through', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, fluxOutput()))

      await provider.imageToImage({ prompt: 'A fox', image: JPEG_BYTES })
      await provider.imageToImage({ prompt: 'A fox', image: WEBP_BYTES.toString('base64') })
      await provider.imageToImage({ prompt: 'A fox', image: GIF_BYTES })
      await provider.imageToImage({ prompt: 'A fox', image: ' https://example.com/in.png ' })

      expect(fetchCall(0).body?.image_url).toMatch(/^data:image\/jpeg;base64,/)
      expect(fetchCall(1).body?.image_url).toBe(
        `data:image/webp;base64,${WEBP_BYTES.toString('base64')}`,
      )
      expect(fetchCall(2).body?.image_url).toMatch(/^data:image\/gif;base64,/)
      expect(fetchCall(3).body?.image_url).toBe('https://example.com/in.png')
    })

    it('uses config.imageToImageModel, and params.model over it', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, fluxOutput()))
      const custom = createProvider({ imageToImageModel: 'fal-ai/flux-lora/image-to-image' })

      await custom.imageToImage({ prompt: 'A fox', image: PNG_BYTES })
      await custom.imageToImage({ prompt: 'A fox', image: PNG_BYTES, model: 'owner/app/i2i' })

      expect(fetchCall(0).url).toBe('https://fal.run/fal-ai/flux-lora/image-to-image')
      expect(fetchCall(1).url).toBe('https://fal.run/owner/app/i2i')
    })

    it('refuses an empty image before any request', async () => {
      await expect(
        provider.imageToImage({ prompt: 'A fox', image: Buffer.alloc(0) }),
      ).rejects.toThrow(/"image" is empty/)
      await expect(provider.imageToImage({ prompt: 'A fox', image: '' })).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('edit()', () => {
    it('runs an instruction edit on Kontext when there is no mask', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      const result = await provider.edit({
        prompt: 'Make it night',
        image: 'https://example.com/day.png',
      })

      expect(fetchCall().url).toBe(`${FAL_DEFAULT_BASE_URL}/${FAL_DEFAULT_EDIT_MODEL}`)
      expect(fetchCall().body).toEqual({
        prompt: 'Make it night',
        image_url: 'https://example.com/day.png',
      })
      expect(result.model).toBe(FAL_DEFAULT_EDIT_MODEL)
    })

    it('inpaints on FLUX Fill with mask_url when a mask is given', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      await provider.edit({
        prompt: 'A hat',
        image: WEBP_BYTES,
        mask: PNG_BYTES.toString('base64'),
        n: 2,
        size: '512x512',
        responseFormat: 'base64',
      })

      expect(fetchCall().url).toBe(`${FAL_DEFAULT_BASE_URL}/${FAL_DEFAULT_INPAINT_MODEL}`)
      expect(fetchCall().body).toEqual({
        prompt: 'A hat',
        image_url: `data:image/webp;base64,${WEBP_BYTES.toString('base64')}`,
        mask_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
        image_size: { width: 512, height: 512 },
        num_images: 2,
        sync_mode: true,
      })
    })

    it('sends extra references as image_urls with the primary image first', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      await provider.edit({
        prompt: 'Put the hat from image 2 on the fox in image 1',
        image: 'https://example.com/fox.png',
        images: [JPEG_BYTES, 'data:image/png;base64,iVBORw0KGgo='],
        model: 'fal-ai/flux-pro/kontext/max/multi',
      })

      expect(fetchCall().url).toBe('https://fal.run/fal-ai/flux-pro/kontext/max/multi')
      expect(fetchCall().body?.image_urls).toEqual([
        'https://example.com/fox.png',
        `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
        'data:image/png;base64,iVBORw0KGgo=',
      ])
    })

    it('uses config.editModel / config.inpaintModel', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, fluxOutput()))
      const custom = createProvider({
        editModel: 'fal-ai/flux-kontext/dev',
        inpaintModel: 'fal-ai/flux-lora/inpainting',
      })

      await custom.edit({ prompt: 'x', image: PNG_BYTES })
      await custom.edit({ prompt: 'x', image: PNG_BYTES, mask: PNG_BYTES })

      expect(fetchCall(0).url).toBe('https://fal.run/fal-ai/flux-kontext/dev')
      expect(fetchCall(1).url).toBe('https://fal.run/fal-ai/flux-lora/inpainting')
    })

    it('refuses an empty mask or reference before any request', async () => {
      await expect(
        provider.edit({ prompt: 'x', image: PNG_BYTES, mask: Buffer.alloc(0) }),
      ).rejects.toThrow(/"mask" is empty/)
      await expect(
        provider.edit({ prompt: 'x', image: PNG_BYTES, images: [Buffer.alloc(0)] }),
      ).rejects.toThrow(/"images\[0\]" is empty/)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('upscale()', () => {
    it('upscales by factor on the clarity upscaler and reads the singular image output', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          image: {
            url: 'https://v3.fal.media/files/up.png',
            content_type: 'image/png',
            width: 4096,
            height: 4096,
          },
          seed: 9,
          timings: {},
        }),
      )

      const result = await provider.upscale({
        image: PNG_BYTES,
        factor: 4,
        prompt: 'sharp detail',
        outputFormat: 'png',
      })

      expect(fetchCall().url).toBe(`${FAL_DEFAULT_BASE_URL}/${FAL_DEFAULT_UPSCALE_MODEL}`)
      expect(fetchCall().body).toEqual({
        image_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
        upscale_factor: 4,
        prompt: 'sharp detail',
        output_format: 'png',
      })
      expect(result).toEqual({
        images: [{ url: 'https://v3.fal.media/files/up.png', mimeType: 'image/png', seed: 9 }],
        model: FAL_DEFAULT_UPSCALE_MODEL,
      })
    })

    it('uses config.upscaleModel and sends only the image by default', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { image: { url: 'https://v3.fal.media/up.png' } }),
      )

      await createProvider({ upscaleModel: 'fal-ai/esrgan' }).upscale({ image: PNG_BYTES })

      expect(fetchCall().url).toBe('https://fal.run/fal-ai/esrgan')
      expect(fetchCall().body).toEqual({
        image_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
      })
    })

    it('refuses width/height (fal scales by factor) and a non-positive factor', async () => {
      await expect(provider.upscale({ image: PNG_BYTES, width: 2048 })).rejects.toThrow(
        /pass "factor"/,
      )
      await expect(provider.upscale({ image: PNG_BYTES, height: 2048 })).rejects.toThrow(TypeError)
      await expect(provider.upscale({ image: PNG_BYTES, factor: 0 })).rejects.toThrow(RangeError)
      await expect(provider.upscale({ image: PNG_BYTES, factor: Number.NaN })).rejects.toThrow(
        RangeError,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('output safety', () => {
    it('drops images the safety checker flagged and logs a warning', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          fluxOutput({
            images: [
              { url: 'https://v3.fal.media/black.jpg' },
              { url: 'https://v3.fal.media/ok.jpg' },
            ],
            has_nsfw_concepts: [true, false],
          }),
        ),
      )

      const { images } = await provider.generate({ prompt: 'A fox', n: 2 })

      expect(images).toEqual([{ url: 'https://v3.fal.media/ok.jpg', seed: 42 }])
      expect(logger.warn).toHaveBeenCalledWith(
        'fal: dropped images flagged by the safety checker',
        { model: FAL_DEFAULT_MODEL, flagged: 1, returned: 1 },
      )
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws content_policy_violation (422) when every image was flagged', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput({ has_nsfw_concepts: [true] })))

      const error = await rejectionOf(provider.generate({ prompt: 'A fox' }))

      expect(error).toBeInstanceOf(FalImageError)
      expect(error).toMatchObject({ status: 422, code: 'content_policy_violation' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'ai-image-generation-fal',
        operation: 'generate',
        error: { name: 'FalHttp422' },
        detail: 'content_policy_violation',
      })
    })

    it('throws empty_output (502) when the output holds no image', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { images: [{ width: 1 }], seed: 1, prompt: 'A fox' }),
      )

      await expect(provider.generate({ prompt: 'A fox' })).rejects.toMatchObject({
        name: 'FalImageError',
        status: 502,
        code: 'empty_output',
      })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'FalHttp502' }, detail: 'empty_output' }),
      )
    })

    it('throws invalid_response (502) for a 2xx answer that is not a JSON object', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }))

      await expect(provider.generate({ prompt: 'A fox' })).rejects.toMatchObject({
        status: 502,
        code: 'invalid_response',
      })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })
  })

  describe('vendor errors and telemetry', () => {
    it('throws FalImageError on a 401 without retrying, and records bond.failure', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(401, { detail: 'Invalid API key' }))

      const error = await rejectionOf(provider.generate({ prompt: 'A fox' }))

      expect(error).toBeInstanceOf(FalImageError)
      expect(error).toMatchObject({
        status: 401,
        code: undefined,
        body: { detail: 'Invalid API key' },
        requestId: undefined,
      })
      expect((error as Error).message).toBe('fal API error 401: Invalid API key')
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'ai-image-generation-fal',
        operation: 'generate',
        error: { name: 'FalHttp401' },
      })
    })

    it('surfaces 422 validation issues by field, without echoing the input', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(422, {
          detail: [
            {
              loc: ['body', 'num_images'],
              msg: 'Input should be less than or equal to 4',
              type: 'less_than_equal',
              input: 9,
            },
          ],
        }),
      )

      const error = await rejectionOf(provider.generate({ prompt: 'A fox', n: 9 }))

      expect(error).toMatchObject({
        status: 422,
        code: 'less_than_equal',
        body: {
          detail: [
            {
              loc: ['body', 'num_images'],
              msg: 'Input should be less than or equal to 4',
              type: 'less_than_equal',
            },
          ],
        },
      })
      expect((error as Error).message).toBe(
        'fal API error 422 (less_than_equal): body.num_images: Input should be less than or equal to 4',
      )
    })

    it('never retries a sync run after a 5xx (it may already have run and been billed)', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(503, { detail: 'No runner', error_type: 'runner_scheduling_failure' }),
      )

      await expect(provider.generate({ prompt: 'A fox' })).rejects.toMatchObject({
        status: 503,
        code: 'runner_scheduling_failure',
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'ai-image-generation-fal',
        operation: 'generate',
        error: { name: 'FalHttp503' },
        detail: 'runner_scheduling_failure',
      })
    })

    it('reads the error type header and quotes a short non-JSON body', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('Bad gateway', {
          status: 502,
          headers: { 'X-Fal-Error-Type': 'internal_error' },
        }),
      )

      const error = await rejectionOf(provider.generate({ prompt: 'A fox' }))

      expect(error).toMatchObject({ status: 502, code: 'internal_error', body: undefined })
      expect((error as Error).message).toBe('fal API error 502 (internal_error): Bad gateway')
    })

    it('truncates a long non-JSON error body and names an empty one', async () => {
      mockFetch.mockResolvedValueOnce(new Response('x'.repeat(500), { status: 500 }))
      mockFetch.mockResolvedValueOnce(new Response('', { status: 500 }))

      const long = await rejectionOf(provider.generate({ prompt: 'A fox' }))
      const empty = await rejectionOf(provider.generate({ prompt: 'A fox' }))

      expect((long as Error).message).toBe(`fal API error 500: ${'x'.repeat(300)}…`)
      expect((empty as Error).message).toBe('fal API error 500: no response body')
    })

    it('keeps the typed error when the error body cannot be read', async () => {
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError('terminated'))
        },
      })
      mockFetch.mockResolvedValueOnce(new Response(broken, { status: 500 }))

      await expect(provider.generate({ prompt: 'A fox' })).rejects.toMatchObject({
        name: 'FalImageError',
        status: 500,
      })
    })

    it('retries a 429 (fal did not run the request) and then succeeds', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          429,
          { detail: 'Reached concurrent requests limit of 10', type: 'concurrent_requests_limit' },
          { 'Retry-After': '0' },
        ),
      )
      mockFetch.mockResolvedValueOnce(jsonResponse(200, fluxOutput()))

      const { images } = await provider.generate({ prompt: 'A fox' })

      expect(images).toHaveLength(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(fetchCall(1).body).toEqual(fetchCall(0).body)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('gives up after maxRetries 429s with the concurrency-limit code', async () => {
      mockFetch.mockImplementation(async () =>
        jsonResponse(
          429,
          { detail: 'Reached concurrent requests limit of 10', type: 'concurrent_requests_limit' },
          { 'Retry-After': '0' },
        ),
      )

      await expect(
        createProvider({ maxRetries: 1 }).generate({ prompt: 'A fox' }),
      ).rejects.toMatchObject({ status: 429, code: 'concurrent_requests_limit' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'FalHttp429' } }),
      )
    })

    it('does not retry a 429 whose Retry-After exceeds the time budget', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(429, { detail: 'slow down' }, { 'Retry-After': '60' }),
      )

      await expect(
        createProvider({ timeoutMs: 1_000 }).generate({ prompt: 'A fox' }),
      ).rejects.toMatchObject({ status: 429 })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('wraps a network failure as status 0 / network_error without retrying the POST', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(provider.generate({ prompt: 'A fox' }))

      expect(error).toBeInstanceOf(FalImageError)
      expect(error).toMatchObject({ status: 0, code: 'network_error', cause })
      expect((error as Error).message).toBe(
        'fal request to fal-ai/flux/schnell failed: fetch failed',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'ai-image-generation-fal',
        operation: 'generate',
        error: { name: 'FalNetworkError' },
        detail: 'network_error',
      })
    })

    it('reports an aborted (timed-out) request as status 0 / timeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      await expect(
        createProvider({ timeoutMs: 50 }).generate({ prompt: 'A fox' }),
      ).rejects.toMatchObject({
        status: 0,
        code: 'timeout',
        message: 'fal request to fal-ai/flux/schnell did not finish within 50 ms.',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'ai-image-generation-fal',
        operation: 'generate',
        error: { name: 'FalTimeout' },
        detail: 'timeout',
      })
    })

    it.each([
      ['generateImage', () => provider.generateImage({ prompt: 'A fox' })],
      ['imageToImage', () => provider.imageToImage({ prompt: 'A fox', image: PNG_BYTES })],
      ['edit', () => provider.edit({ prompt: 'A fox', image: PNG_BYTES })],
      ['upscale', () => provider.upscale({ image: PNG_BYTES })],
    ])('records the %s operation name on failure', async (operation, run) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(500, { detail: 'boom' }))

      await expect(run()).rejects.toBeInstanceOf(FalImageError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'ai-image-generation-fal',
        operation,
        error: { name: 'FalHttp500' },
      })
    })

    it('exposes the default hosts as constants', () => {
      expect(FAL_DEFAULT_BASE_URL).toBe('https://fal.run')
      expect(FAL_DEFAULT_QUEUE_BASE_URL).toBe('https://queue.fal.run')
    })
  })
})
