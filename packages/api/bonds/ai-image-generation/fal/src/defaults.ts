/**
 * fal.ai endpoint and tuning defaults.
 *
 * @module
 */

import type { FalImageSizePreset } from './types.js'

/** fal's synchronous run host. Override with `FAL_BASE_URL`. */
export const FAL_DEFAULT_BASE_URL = 'https://fal.run'

/** fal's queue host. A `FAL_BASE_URL` override replaces it too, unless `queueBaseUrl` is configured. */
export const FAL_DEFAULT_QUEUE_BASE_URL = 'https://queue.fal.run'

/** Default text-to-image endpoint (`generate()` / `generateImage()`). Override with `FAL_IMAGE_MODEL`. */
export const FAL_DEFAULT_MODEL = 'fal-ai/flux/schnell'

/** Default image-to-image endpoint (`imageToImage()`). */
export const FAL_DEFAULT_IMAGE_TO_IMAGE_MODEL = 'fal-ai/flux/dev/image-to-image'

/** Default instruction-edit endpoint (`edit()` without a mask). */
export const FAL_DEFAULT_EDIT_MODEL = 'fal-ai/flux-pro/kontext'

/** Default inpainting endpoint (`edit()` with a mask). */
export const FAL_DEFAULT_INPAINT_MODEL = 'fal-ai/flux-pro/v1/fill'

/** Default upscaling endpoint (`upscale()`). */
export const FAL_DEFAULT_UPSCALE_MODEL = 'fal-ai/clarity-upscaler'

/** Default total time budget per call, in milliseconds (queue polling included). */
export const FAL_DEFAULT_TIMEOUT_MS = 300_000

/** Default delay between queue status polls, in milliseconds. */
export const FAL_DEFAULT_POLL_INTERVAL_MS = 1_000

/** Default number of retries for a 429, or for a failed idempotent queue GET. */
export const FAL_DEFAULT_MAX_RETRIES = 2

/** fal's named `image_size` presets, accepted verbatim as a `size`. */
export const FAL_IMAGE_SIZE_PRESETS: readonly FalImageSizePreset[] = [
  'square_hd',
  'square',
  'portrait_4_3',
  'portrait_16_9',
  'landscape_4_3',
  'landscape_16_9',
]
