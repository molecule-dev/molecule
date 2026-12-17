/**
 * Cloudinary implementation of ImageProvider.
 *
 * Every operation uploads the buffer with a signed Upload API request,
 * downloads the transformed result from a signed delivery URL, then deletes
 * the temporary upload and invalidates its CDN copies. `getMetadata` needs
 * only the upload. Credentials are read from the environment on every call.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions even when
// provider.js is imported directly (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type {
  CropOptions,
  ImageFormat,
  ImageMetadata,
  ImageProvider,
  OptimizeOptions,
  ResizeOptions,
  RotateOptions,
} from '@molecule/api-image'

import {
  buildDeliveryUrl,
  type CloudinaryCredentials,
  type CloudinaryRequestSettings,
  destroyImage,
  fetchDerivedImage,
  readCredentials,
  uploadImage,
} from './client.js'
import { CLOUDINARY_DEFAULT_DELIVERY_URL, CLOUDINARY_DEFAULT_TIMEOUT_MS } from './constants.js'
import {
  buildCropTransformation,
  buildOptimizeTransformation,
  buildQualityTransformation,
  buildResizeTransformation,
  buildRotateTransformation,
  buildThumbnailTransformation,
  FLIP_TRANSFORMATION,
  FLOP_TRANSFORMATION,
  formatToExtension,
  normalizeFormat,
} from './transformations.js'
import type { CloudinaryConfig, CloudinaryDeliveryType, CloudinaryUploadedImage } from './types.js'

/**
 * The `ImageFormat`s this bond can produce. Cloudinary encodes every format
 * the core defines, WebP and AVIF included.
 */
export const SUPPORTED_FORMATS: readonly ImageFormat[] = [
  'jpeg',
  'png',
  'webp',
  'avif',
  'gif',
  'tiff',
]

/**
 * Returns the image formats this bond can produce.
 *
 * @returns The list of supported `ImageFormat`s for capability feature-detection.
 */
export const getSupportedFormats = (): readonly ImageFormat[] => SUPPORTED_FORMATS

/** Provider config with every default applied. */
interface ResolvedSettings extends CloudinaryRequestSettings {
  deliveryType: CloudinaryDeliveryType
  deliveryBaseUrl: string
  folder: string | undefined
  deleteAfterProcessing: boolean
}

/**
 * Applies defaults to the provider config and validates it.
 *
 * @param config - The provider config.
 * @returns The resolved settings.
 * @throws {TypeError} If `deliveryType`, `signatureAlgorithm` or `deliveryBaseUrl` is invalid.
 * @throws {RangeError} If `timeoutMs` is not a positive integer.
 */
const resolveSettings = (config: CloudinaryConfig): ResolvedSettings => {
  const deliveryType = config.deliveryType ?? 'authenticated'
  if (deliveryType !== 'authenticated' && deliveryType !== 'upload') {
    throw new TypeError(
      `Cloudinary deliveryType must be "authenticated" or "upload" (got "${String(deliveryType)}").`,
    )
  }
  const signatureAlgorithm = config.signatureAlgorithm ?? 'sha1'
  if (signatureAlgorithm !== 'sha1' && signatureAlgorithm !== 'sha256') {
    throw new TypeError(
      `Cloudinary signatureAlgorithm must be "sha1" or "sha256" (got "${String(signatureAlgorithm)}").`,
    )
  }
  const timeoutMs = config.timeoutMs ?? CLOUDINARY_DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `Cloudinary timeoutMs must be a positive integer (got ${String(timeoutMs)}).`,
    )
  }
  const deliveryBaseUrl = (config.deliveryBaseUrl ?? CLOUDINARY_DEFAULT_DELIVERY_URL).replace(
    /\/+$/,
    '',
  )
  if (!/^https?:\/\/[^/]/.test(deliveryBaseUrl)) {
    throw new TypeError(
      `Cloudinary deliveryBaseUrl must be an http(s) URL (got "${deliveryBaseUrl}").`,
    )
  }
  return {
    deliveryType,
    signatureAlgorithm,
    timeoutMs,
    deliveryBaseUrl,
    folder: config.folder?.replace(/^\/+|\/+$/g, '') || undefined,
    deleteAfterProcessing: config.deleteAfterProcessing ?? true,
  }
}

/**
 * Checks the image input before anything is sent.
 *
 * @param input - The value passed as image data.
 * @throws {TypeError} If the input is not a non-empty Buffer.
 */
const assertImageInput = (input: unknown): void => {
  if (!(input instanceof Uint8Array) || input.length === 0) {
    throw new TypeError('Cloudinary image input must be a non-empty Buffer.')
  }
}

/**
 * Creates a Cloudinary-backed image provider.
 *
 * @param config - Optional provider configuration (delivery type, folder, cleanup, signing, timeout).
 * @returns An `ImageProvider` backed by Cloudinary.
 * @throws {TypeError} If the config holds an unsupported value.
 * @throws {RangeError} If `timeoutMs` is not a positive integer.
 */
export const createProvider = (config: CloudinaryConfig = {}): ImageProvider => {
  const settings = resolveSettings(config)

  /**
   * Deletes a temporary upload. A failure is already reported to
   * `trackBondFailure` by `destroyImage`; it is logged here and never thrown,
   * so a cleanup problem cannot discard a finished result.
   *
   * @param uploaded - The temporary upload.
   * @param credentials - The Cloudinary credentials.
   */
  const removeUpload = async (
    uploaded: CloudinaryUploadedImage,
    credentials: CloudinaryCredentials,
  ): Promise<void> => {
    try {
      await destroyImage(uploaded.publicId, settings.deliveryType, credentials, settings)
    } catch (error) {
      getLogger().warn(
        `Cloudinary could not delete the temporary upload "${uploaded.publicId}"; delete it in the Cloudinary Media Library to free storage.`,
        error,
      )
    }
  }

  /**
   * Uploads the input, runs `use` with the upload, and deletes the upload afterwards.
   *
   * @param input - The image bytes.
   * @param mediaMetadata - Whether to request metadata and transparency analysis.
   * @param use - The work to do with the uploaded image.
   * @returns What `use` returns.
   */
  const withUpload = async <T>(
    input: Buffer,
    mediaMetadata: boolean,
    use: (uploaded: CloudinaryUploadedImage, credentials: CloudinaryCredentials) => Promise<T>,
  ): Promise<T> => {
    assertImageInput(input)
    const credentials = readCredentials()
    const uploaded = await uploadImage(
      input,
      { type: settings.deliveryType, folder: settings.folder, mediaMetadata },
      credentials,
      settings,
    )
    try {
      return await use(uploaded, credentials)
    } finally {
      if (settings.deleteAfterProcessing) await removeUpload(uploaded, credentials)
    }
  }

  /**
   * Uploads the input and downloads it with a transformation applied.
   *
   * @param input - The image bytes.
   * @param transformation - The transformation string (empty for none).
   * @param extension - Output extension; defaults to the original's format.
   * @returns The transformed image bytes.
   */
  const transform = (input: Buffer, transformation: string, extension?: string): Promise<Buffer> =>
    withUpload(input, false, (uploaded, credentials) =>
      fetchDerivedImage(
        buildDeliveryUrl(
          {
            deliveryBaseUrl: settings.deliveryBaseUrl,
            deliveryType: settings.deliveryType,
            transformation,
            uploaded,
            extension: extension ?? uploaded.format,
          },
          credentials,
          settings.signatureAlgorithm,
        ),
        settings,
      ),
    )

  return {
    async resize(input: Buffer, options: ResizeOptions): Promise<Buffer> {
      const transformation = buildResizeTransformation(options)
      if (transformation === undefined) {
        // Neither width nor height: nothing to resize, so no upload either.
        assertImageInput(input)
        return Buffer.from(input)
      }
      return transform(input, transformation)
    },

    async crop(input: Buffer, options: CropOptions): Promise<Buffer> {
      return transform(input, buildCropTransformation(options))
    },

    async convert(input: Buffer, format: ImageFormat, quality?: number): Promise<Buffer> {
      const extension = formatToExtension(format)
      return transform(input, buildQualityTransformation(quality), extension)
    },

    async thumbnail(input: Buffer, size: number): Promise<Buffer> {
      return transform(input, buildThumbnailTransformation(size))
    },

    async optimize(input: Buffer, options?: OptimizeOptions): Promise<Buffer> {
      const resolved = options ?? {}
      const extension =
        resolved.format === undefined ? undefined : formatToExtension(resolved.format)
      return transform(input, buildOptimizeTransformation(resolved), extension)
    },

    async getMetadata(input: Buffer): Promise<ImageMetadata> {
      return withUpload(input, true, async (uploaded) => ({
        width: uploaded.width,
        height: uploaded.height,
        format: normalizeFormat(uploaded.format),
        size: input.length,
        hasAlpha: uploaded.semiTransparent === true,
        ...(uploaded.density === undefined ? {} : { density: uploaded.density }),
      }))
    },

    async rotate(input: Buffer, options: RotateOptions): Promise<Buffer> {
      return transform(input, buildRotateTransformation(options))
    },

    async flip(input: Buffer): Promise<Buffer> {
      return transform(input, FLIP_TRANSFORMATION)
    },

    async flop(input: Buffer): Promise<Buffer> {
      return transform(input, FLOP_TRANSFORMATION)
    },
  }
}

/**
 * Default Cloudinary provider instance, lazily initialized on first access.
 */
let _provider: ImageProvider | null = null

/**
 * The provider implementation, lazily initialized with default config.
 */
export const provider: ImageProvider = new Proxy({} as ImageProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
