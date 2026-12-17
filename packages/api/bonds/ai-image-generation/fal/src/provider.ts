/**
 * fal.ai implementation of AIImageGenerationProvider.
 *
 * Maps the core's params onto fal's FLUX-family input schema (`prompt`,
 * `image_size`, `num_images`, `image_url`, `mask_url`, …), runs the endpoint
 * through the transport in `client.ts` (sync or queue), and normalizes fal's
 * `images[]` / `image` output into `GeneratedImage`s. Failures from fal are
 * recorded with `trackBondFailure` before they are rethrown.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  GeneratedImage,
  GenerateImageParams,
  ImageEditParams,
  ImageGenerateParams,
  ImageGenerationResult,
  ImageToImageParams,
  UpscaleImageParams,
} from '@molecule/api-ai-image-generation'
import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'

import { assertModelId, nonEmpty, runFal } from './client.js'
import {
  FAL_DEFAULT_EDIT_MODEL,
  FAL_DEFAULT_IMAGE_TO_IMAGE_MODEL,
  FAL_DEFAULT_INPAINT_MODEL,
  FAL_DEFAULT_MODEL,
  FAL_DEFAULT_UPSCALE_MODEL,
  FAL_IMAGE_SIZE_PRESETS,
} from './defaults.js'
import { FalImageError } from './errors.js'
import type {
  FalImageGenerationConfig,
  FalImageProvider,
  FalImageSize,
  FalImageSizePreset,
} from './types.js'

const logger = getLogger()

/** This bond's id in `bond.failure` telemetry. */
const TELEMETRY_BOND = 'ai-image-generation-fal'

/** Long side, in pixels, of a size derived from an aspect ratio (fal's 1024-class presets). */
const ASPECT_RATIO_LONG_SIDE = 1024

/** Provider operations, as recorded in failure telemetry. */
type FalOperation = 'generate' | 'generateImage' | 'imageToImage' | 'edit' | 'upscale'

/**
 * Whether a value is a plain JSON object.
 *
 * @param value - The parsed value.
 * @returns `true` for a non-null, non-array object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether a string is one of fal's named `image_size` presets.
 *
 * @param value - The candidate.
 * @returns `true` for a preset name.
 */
const isSizePreset = (value: string): value is FalImageSizePreset =>
  (FAL_IMAGE_SIZE_PRESETS as readonly string[]).includes(value)

/**
 * Validates a positive integer pixel dimension.
 *
 * @param name - The param name, for the error message.
 * @param value - The value.
 * @returns The value.
 * @throws {RangeError} When the value is not a positive integer.
 */
function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`"${name}" must be a positive integer (got ${value}).`)
  }
  return value
}

/**
 * Validates an image count. `undefined` lets the model use its default (1).
 *
 * @param name - The param name (`n` or `count`).
 * @param value - The requested count.
 * @returns The count to send as `num_images`, or `undefined` to omit it.
 * @throws {RangeError} When the count is not an integer `>= 1`.
 */
function resolveCount(name: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`"${name}" must be an integer >= 1 (got ${value}).`)
  }
  return value
}

/**
 * Maps the core's `size` string to fal's `image_size`: `WIDTHxHEIGHT` becomes
 * `{ width, height }`, a fal preset name passes through, and `auto` (or no
 * size) leaves the model default.
 *
 * @param size - The requested size.
 * @returns The `image_size` to send, or `undefined` to omit it.
 * @throws {TypeError} When the size is neither `WxH`, `auto`, nor a preset.
 */
function parseSize(size: string | undefined): FalImageSize | undefined {
  if (size === undefined) return undefined
  const trimmed = size.trim()
  if (trimmed === '' || trimmed === 'auto') return undefined
  if (isSizePreset(trimmed)) return trimmed
  const match = /^(\d+)\s*[xX]\s*(\d+)$/.exec(trimmed)
  if (!match) {
    throw new TypeError(
      `"size" must be "WIDTHxHEIGHT" (e.g. "1024x768"), "auto", or a fal preset (${FAL_IMAGE_SIZE_PRESETS.join(', ')}) — got "${size}".`,
    )
  }
  return {
    width: positiveInteger('size width', Number(match[1])),
    height: positiveInteger('size height', Number(match[2])),
  }
}

/**
 * Rounds a pixel length to fal's 16-pixel grid (at least 16).
 *
 * @param value - The length.
 * @returns The rounded length.
 */
const roundTo16 = (value: number): number => Math.max(16, Math.round(value / 16) * 16)

/**
 * Derives `{ width, height }` from an `aspectRatio` such as `16:9`: the long
 * side is 1024 px and the short side is rounded to a multiple of 16, which
 * reproduces fal's presets for the common ratios (16:9 → 1024x576).
 *
 * @param aspectRatio - The ratio, `W:H`.
 * @returns Pixel dimensions.
 * @throws {TypeError} When the ratio is not two positive numbers `W:H`.
 */
function sizeFromAspectRatio(aspectRatio: string): FalImageSize {
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(aspectRatio)
  const ratioWidth = Number(match?.[1])
  const ratioHeight = Number(match?.[2])
  if (!match || !(ratioWidth > 0) || !(ratioHeight > 0)) {
    throw new TypeError(`"aspectRatio" must look like "16:9" (got "${aspectRatio}").`)
  }
  return ratioWidth >= ratioHeight
    ? {
        width: ASPECT_RATIO_LONG_SIDE,
        height: roundTo16((ASPECT_RATIO_LONG_SIDE * ratioHeight) / ratioWidth),
      }
    : {
        width: roundTo16((ASPECT_RATIO_LONG_SIDE * ratioWidth) / ratioHeight),
        height: ASPECT_RATIO_LONG_SIDE,
      }
}

/**
 * Maps Stability-style `width`/`height`/`aspectRatio` to fal's `image_size`.
 *
 * @param params - The generation params.
 * @returns The `image_size` to send, or `undefined` to omit it.
 * @throws {TypeError} When only one of `width`/`height` is set.
 */
function sizeFromDimensions(params: GenerateImageParams): FalImageSize | undefined {
  const { width, height, aspectRatio } = params
  if (width !== undefined || height !== undefined) {
    if (width === undefined || height === undefined) {
      throw new TypeError(
        'Set both "width" and "height" (fal sizes an image by both), or use "aspectRatio".',
      )
    }
    return { width: positiveInteger('width', width), height: positiveInteger('height', height) }
  }
  return aspectRatio === undefined ? undefined : sizeFromAspectRatio(aspectRatio)
}

/**
 * Sniffs an image MIME type from its magic number.
 *
 * @param bytes - The image bytes.
 * @returns The MIME type (PNG when unrecognized).
 */
function sniffMimeType(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return 'image/png'
}

/**
 * Converts an image param to the `image_url` form fal accepts: an http(s) URL
 * or `data:` URI passes through; a Buffer or bare base64 string becomes a
 * `data:` URI with the MIME type sniffed from the bytes.
 *
 * @param input - Buffer, base64 string, data URI or http(s) URL.
 * @param field - The param name, for the error message.
 * @returns The value for an `image_url`-style field.
 * @throws {TypeError} When the image is empty.
 */
function toImageUrl(input: Buffer | string, field: string): string {
  if (typeof input === 'string' && /^(https?:\/\/|data:)/i.test(input.trim())) {
    return input.trim()
  }
  const bytes = typeof input === 'string' ? Buffer.from(input.trim(), 'base64') : input
  if (bytes.length === 0) {
    throw new TypeError(
      `"${field}" is empty — pass image bytes (Buffer), a base64 string, a data: URI or an http(s) URL.`,
    )
  }
  return `data:${sniffMimeType(bytes)};base64,${bytes.toString('base64')}`
}

/**
 * Maps one fal image file (`{ url, content_type, width, height }`) to a
 * `GeneratedImage`. A base64 `data:` URI (returned when `sync_mode` is on)
 * becomes `base64` + `mimeType`; any other URL stays a `url`.
 *
 * @param file - The raw image file object.
 * @returns The image, or `undefined` when the entry has no URL.
 */
function toGeneratedImage(file: unknown): GeneratedImage | undefined {
  if (!isRecord(file) || typeof file.url !== 'string' || !file.url) return undefined
  const image: GeneratedImage = {}
  let mimeType = typeof file.content_type === 'string' ? nonEmpty(file.content_type) : undefined
  const comma = file.url.indexOf(',')
  const meta = file.url.startsWith('data:') && comma > 0 ? file.url.slice(5, comma).split(';') : []
  if (meta.includes('base64')) {
    image.base64 = file.url.slice(comma + 1)
    mimeType = nonEmpty(meta[0]) ?? mimeType
  } else {
    image.url = file.url
  }
  if (mimeType) image.mimeType = mimeType
  return image
}

/**
 * Normalizes a fal output into images. Images fal's safety checker flagged
 * (`has_nsfw_concepts[i] === true`) come back blacked out, so they are
 * dropped and logged; an answer with no usable image throws.
 *
 * @param output - The model output.
 * @param prompt - The prompt that was sent, if any (to detect a rewritten one).
 * @param model - The endpoint id, for messages.
 * @returns The usable images.
 * @throws {FalImageError} `content_policy_violation` (422) when every image
 *   was flagged; `empty_output` (502) when the output held no image.
 */
function collectImages(
  output: Record<string, unknown>,
  prompt: string | undefined,
  model: string,
): GeneratedImage[] {
  const files = Array.isArray(output.images)
    ? output.images
    : output.image !== undefined
      ? [output.image]
      : []
  const flags = Array.isArray(output.has_nsfw_concepts) ? output.has_nsfw_concepts : []
  const seed =
    typeof output.seed === 'number' && Number.isFinite(output.seed) ? output.seed : undefined
  const returnedPrompt = typeof output.prompt === 'string' ? nonEmpty(output.prompt) : undefined
  const revisedPrompt =
    returnedPrompt !== undefined && prompt !== undefined && returnedPrompt !== prompt.trim()
      ? returnedPrompt
      : undefined

  const images: GeneratedImage[] = []
  let flagged = 0
  for (const [index, file] of files.entries()) {
    if (flags[index] === true) {
      flagged++
      continue
    }
    const image = toGeneratedImage(file)
    if (!image) continue
    if (seed !== undefined) image.seed = seed
    if (revisedPrompt !== undefined) image.revisedPrompt = revisedPrompt
    images.push(image)
  }

  if (images.length === 0) {
    if (flagged > 0) {
      throw new FalImageError(
        `fal's safety checker flagged all ${flagged} generated image(s) for ${model} (fal returns flagged images blacked out) — change the prompt and try again.`,
        { status: 422, code: 'content_policy_violation' },
      )
    }
    throw new FalImageError(
      `fal API error (502): the output of ${model} held no image (no images[] or image entry with a url).`,
      { status: 502, code: 'empty_output' },
    )
  }
  if (flagged > 0) {
    // A flagged image is not a failed request (its siblings are fine), but it
    // must not vanish silently: the caller asked for more images than it gets.
    logger.warn('fal: dropped images flagged by the safety checker', {
      model,
      flagged,
      returned: images.length,
    })
  }
  return images
}

/**
 * The `bond.failure` error name for a fal error: `FalHttp<status>`, or
 * `FalTimeout` / `FalNetworkError` when fal answered nothing.
 *
 * @param error - The fal error.
 * @returns A class-stable error name.
 */
function telemetryName(error: FalImageError): string {
  if (error.status > 0) return `FalHttp${error.status}`
  return error.code === 'timeout' ? 'FalTimeout' : 'FalNetworkError'
}

/**
 * Builds the shared FLUX-family input from Stability-style params.
 *
 * @param params - The generation params.
 * @returns The model input.
 */
function diffusionInput(params: GenerateImageParams): Record<string, unknown> {
  const input: Record<string, unknown> = { prompt: params.prompt }
  if (params.negativePrompt) input.negative_prompt = params.negativePrompt
  const imageSize = sizeFromDimensions(params)
  if (imageSize !== undefined) input.image_size = imageSize
  const count = resolveCount('count', params.count)
  if (count !== undefined) input.num_images = count
  if (params.seed !== undefined) input.seed = params.seed
  if (params.guidanceScale !== undefined) input.guidance_scale = params.guidanceScale
  if (params.steps !== undefined) input.num_inference_steps = params.steps
  if (params.outputFormat) input.output_format = params.outputFormat
  return input
}

/**
 * fal.ai image generation provider implementing every core operation over
 * fal's REST API.
 */
class FalImageGenerationProvider implements FalImageProvider {
  readonly name = 'fal'
  private readonly config: FalImageGenerationConfig

  /**
   * Creates the provider. Nothing is read from the environment here — every
   * setting is resolved on each call so late-set secrets are honoured.
   *
   * @param config - Optional overrides; env-backed fields fall back to their env var.
   */
  constructor(config: FalImageGenerationConfig = {}) {
    this.config = config
  }

  /**
   * Generate images from a text prompt (OpenAI-style params). `size` maps to
   * `image_size`, `n` to `num_images`, and `responseFormat: 'base64'` turns on
   * `sync_mode` so images come back inline. `quality` and `style` are not
   * forwarded — FLUX has no such inputs.
   *
   * @param params - Prompt, model, count, size and response format.
   * @returns The generated images and the endpoint id that produced them.
   */
  async generate(params: ImageGenerateParams): Promise<ImageGenerationResult> {
    const input: Record<string, unknown> = { prompt: params.prompt }
    const imageSize = parseSize(params.size)
    if (imageSize !== undefined) input.image_size = imageSize
    const count = resolveCount('n', params.n)
    if (count !== undefined) input.num_images = count
    if (params.responseFormat === 'base64') input.sync_mode = true
    return this.execute('generate', params.model ?? this.textModel(), input, params.prompt)
  }

  /**
   * Generate images from a text prompt (Stability-style params): width/height
   * (or `aspectRatio`), `count`, `negativePrompt`, `seed`, `guidanceScale`,
   * `steps` and `outputFormat` map to fal's inputs. `stylePreset` is not
   * forwarded.
   *
   * @param params - Prompt, dimensions and sampling params.
   * @returns The generated images and the endpoint id that produced them.
   */
  async generateImage(params: GenerateImageParams): Promise<ImageGenerationResult> {
    return this.execute(
      'generateImage',
      params.model ?? this.textModel(),
      diffusionInput(params),
      params.prompt,
    )
  }

  /**
   * Transform an image guided by a prompt (`image_url` + `strength`), on
   * `imageToImageModel` (default `fal-ai/flux/dev/image-to-image`) — NOT on
   * `FAL_IMAGE_MODEL`, which is text-to-image only.
   *
   * @param params - Source image, prompt, strength and sampling params.
   * @returns The transformed images and the endpoint id that produced them.
   */
  async imageToImage(params: ImageToImageParams): Promise<ImageGenerationResult> {
    const input = diffusionInput(params)
    input.image_url = toImageUrl(params.image, 'image')
    if (params.strength !== undefined) input.strength = params.strength
    const model = params.model ?? this.config.imageToImageModel ?? FAL_DEFAULT_IMAGE_TO_IMAGE_MODEL
    return this.execute('imageToImage', model, input, params.prompt)
  }

  /**
   * Edit an image. Without a `mask` this is an instruction edit on `editModel`
   * (default `fal-ai/flux-pro/kontext`); with a `mask` (white = repaint) it is
   * inpainting on `inpaintModel` (default `fal-ai/flux-pro/v1/fill`, sent as
   * `mask_url`). Extra `images` are sent as `image_urls` (with `image` first)
   * for multi-reference endpoints such as `fal-ai/flux-pro/kontext/max/multi`.
   *
   * @param params - Source image(s), prompt, optional mask, count, size and response format.
   * @returns The edited images and the endpoint id that produced them.
   */
  async edit(params: ImageEditParams): Promise<ImageGenerationResult> {
    const imageUrl = toImageUrl(params.image, 'image')
    const input: Record<string, unknown> = { prompt: params.prompt, image_url: imageUrl }
    if (params.mask !== undefined) input.mask_url = toImageUrl(params.mask, 'mask')
    if (params.images && params.images.length > 0) {
      input.image_urls = [
        imageUrl,
        ...params.images.map((reference, index) => toImageUrl(reference, `images[${index}]`)),
      ]
    }
    const imageSize = parseSize(params.size)
    if (imageSize !== undefined) input.image_size = imageSize
    const count = resolveCount('n', params.n)
    if (count !== undefined) input.num_images = count
    if (params.responseFormat === 'base64') input.sync_mode = true
    const model =
      params.model ??
      (params.mask !== undefined
        ? (this.config.inpaintModel ?? FAL_DEFAULT_INPAINT_MODEL)
        : (this.config.editModel ?? FAL_DEFAULT_EDIT_MODEL))
    return this.execute('edit', model, input, params.prompt)
  }

  /**
   * Upscale an image by `factor` (`upscale_factor`, model default 2) on
   * `upscaleModel` (default `fal-ai/clarity-upscaler`). fal upscalers scale by
   * a factor, so `width`/`height` are refused rather than silently ignored.
   *
   * @param params - Source image, factor, optional prompt and output format.
   * @returns The upscaled image and the endpoint id that produced it.
   * @throws {TypeError} When `width` or `height` is set.
   */
  async upscale(params: UpscaleImageParams): Promise<ImageGenerationResult> {
    if (params.width !== undefined || params.height !== undefined) {
      throw new TypeError(
        'fal upscalers scale by a factor, not to a target size — pass "factor" (e.g. 2) instead of "width"/"height".',
      )
    }
    const input: Record<string, unknown> = { image_url: toImageUrl(params.image, 'image') }
    if (params.factor !== undefined) {
      if (!Number.isFinite(params.factor) || params.factor <= 0) {
        throw new RangeError(`"factor" must be a positive number (got ${params.factor}).`)
      }
      input.upscale_factor = params.factor
    }
    if (params.prompt) input.prompt = params.prompt
    if (params.outputFormat) input.output_format = params.outputFormat
    const model = this.config.upscaleModel ?? FAL_DEFAULT_UPSCALE_MODEL
    return this.execute('upscale', model, input, undefined)
  }

  /**
   * The text-to-image endpoint id, resolved on each call.
   *
   * @returns The configured model, `FAL_IMAGE_MODEL`, or `fal-ai/flux/schnell`.
   */
  private textModel(): string {
    return (
      nonEmpty(this.config.defaultModel) ??
      nonEmpty(process.env.FAL_IMAGE_MODEL) ??
      FAL_DEFAULT_MODEL
    )
  }

  /**
   * Runs one endpoint and normalizes its images. `defaultInput` is merged
   * under the mapped input. A `FalImageError` is recorded as `bond.failure`
   * before it is rethrown; configuration and input errors are not (they are
   * the caller's to fix, and never reached fal).
   *
   * @param operation - The provider operation, for telemetry.
   * @param model - The endpoint id.
   * @param input - The mapped model input.
   * @param prompt - The prompt that was sent, if any.
   * @returns The normalized result.
   */
  private async execute(
    operation: FalOperation,
    model: string,
    input: Record<string, unknown>,
    prompt: string | undefined,
  ): Promise<ImageGenerationResult> {
    const endpoint = assertModelId(model)
    try {
      const output = await runFal(endpoint, { ...this.config.defaultInput, ...input }, this.config)
      return { images: collectImages(output, prompt, endpoint), model: endpoint }
    } catch (error) {
      if (error instanceof FalImageError) {
        trackBondFailure({
          bond: TELEMETRY_BOND,
          operation,
          error: { name: telemetryName(error) },
          ...(error.code ? { detail: error.code } : {}),
        })
      }
      throw error
    }
  }
}

/**
 * Creates a fal.ai image generation provider.
 *
 * @param config - Optional overrides (API key, base URLs, models, mode, timeouts, default input).
 * @returns A provider backed by fal, with `generateImage`, `imageToImage`, `edit` and `upscale` always present.
 */
export function createProvider(config?: FalImageGenerationConfig): FalImageProvider {
  return new FalImageGenerationProvider(config)
}

/**
 * The default provider, configured from env vars on each call (wire with
 * `setProvider(provider)`). Safe to import before secrets are loaded.
 */
export const provider: FalImageProvider = createProvider()
