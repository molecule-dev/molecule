/**
 * fal.ai image generation provider types.
 *
 * @module
 */

import type { AIImageGenerationProvider } from '@molecule/api-ai-image-generation'

/**
 * How requests reach fal: `'sync'` POSTs to `fal.run` and holds the connection
 * until the image is ready; `'queue'` submits to `queue.fal.run`, polls the
 * request's status, then fetches the result (fal's recommended mode for slow
 * models, and the only one that can cancel a request that ran out of time).
 */
export type FalRequestMode = 'sync' | 'queue'

/**
 * fal's named `image_size` presets (FLUX-family input schema).
 */
export type FalImageSizePreset =
  'square_hd' | 'square' | 'portrait_4_3' | 'portrait_16_9' | 'landscape_4_3' | 'landscape_16_9'

/**
 * The `image_size` value sent to fal: a named preset or explicit pixel dimensions.
 */
export type FalImageSize = FalImageSizePreset | { width: number; height: number }

/**
 * The provider {@link createProvider} returns: an `AIImageGenerationProvider`
 * whose optional `generateImage`, `imageToImage`, `edit` and `upscale` are
 * always present, so code holding this bond (not a provider read back through
 * `getProvider()`) calls them without a check.
 */
export type FalImageProvider = AIImageGenerationProvider &
  Required<Pick<AIImageGenerationProvider, 'generateImage' | 'imageToImage' | 'edit' | 'upscale'>>

/**
 * Configuration for the fal image generation provider. Every field is
 * optional; env-backed fields fall back to their env var, read on each call
 * (never at import time), so secrets resolved after startup are honoured.
 */
export interface FalImageGenerationConfig {
  /** fal API key (`<key_id>:<key_secret>`). Defaults to the `FAL_KEY` env var (required). */
  apiKey?: string
  /**
   * Base URL for synchronous runs. Defaults to `FAL_BASE_URL`, then
   * `https://fal.run`. When set (here or via `FAL_BASE_URL`) it ALSO replaces
   * the queue host unless `queueBaseUrl` is given.
   */
  baseUrl?: string
  /**
   * Base URL for queue requests. Defaults to `baseUrl` / `FAL_BASE_URL` when
   * one is set, otherwise `https://queue.fal.run`.
   */
  queueBaseUrl?: string
  /**
   * Text-to-image endpoint id for `generate()` and `generateImage()`.
   * Defaults to `FAL_IMAGE_MODEL`, then `fal-ai/flux/schnell`.
   */
  defaultModel?: string
  /** Endpoint id for `imageToImage()`. Defaults to `fal-ai/flux/dev/image-to-image`. */
  imageToImageModel?: string
  /** Endpoint id for `edit()` without a mask. Defaults to `fal-ai/flux-pro/kontext`. */
  editModel?: string
  /** Endpoint id for `edit()` with a mask (inpainting). Defaults to `fal-ai/flux-pro/v1/fill`. */
  inpaintModel?: string
  /** Endpoint id for `upscale()`. Defaults to `fal-ai/clarity-upscaler`. */
  upscaleModel?: string
  /** `'sync'` (default) or `'queue'` — see {@link FalRequestMode}. */
  mode?: FalRequestMode
  /** Total time budget per call in milliseconds, including queue polling. Defaults to 300000. */
  timeoutMs?: number
  /** Delay between queue status polls in milliseconds. Defaults to 1000. */
  pollIntervalMs?: number
  /**
   * Retries for a 429 (fal rejected the request without running it) and,
   * for idempotent queue GETs only, a 5xx or network failure. A sync run or
   * queue submit is never retried after a 5xx or network failure, since it may
   * already have run (and been billed). Defaults to 2.
   */
  maxRetries?: number
  /**
   * Extra model-specific input fields merged into EVERY request, under the
   * fields this bond maps from the call's params (mapped fields win). Use it
   * for inputs the core params cannot express, e.g. `{ acceleration: 'high' }`
   * or `{ safety_tolerance: '5' }`. Never put secrets here.
   */
  defaultInput?: Record<string, unknown>
}

/**
 * One entry of a fal model validation error (`422`, `detail` array).
 */
export interface FalValidationIssue {
  /** Path to the offending input field, e.g. `['body', 'num_images']`. */
  loc?: Array<string | number>
  /** Human-readable reason. */
  msg?: string
  /** Machine-readable reason, e.g. `'less_than_equal'`. */
  type?: string
}

/**
 * The parsed body of a non-2xx fal response, reduced to the documented fields.
 * Request-pipeline errors carry a string `detail` plus `error_type`; model
 * input errors carry a `detail` array; the sync concurrency limit (429)
 * carries `type: 'concurrent_requests_limit'`.
 */
export interface FalErrorBody {
  /** Error message, or the list of input validation issues. */
  detail?: string | FalValidationIssue[]
  /** Request-pipeline error category, e.g. `'request_timeout'`, `'runner_server_error'`. */
  error_type?: string
  /** Error category on 429 responses, e.g. `'concurrent_requests_limit'`. */
  type?: string
}

/**
 * Fields of a {@link FalImageError}.
 */
export interface FalImageErrorDetails {
  /**
   * HTTP status from fal; `0` when fal could not be reached or the call ran
   * out of time; a synthetic `502` when a 2xx answer was unusable or empty;
   * a synthetic `422` when fal's safety checker flagged every image.
   */
  status: number
  /** fal's error category, or this bond's (`network_error`, `timeout`, `invalid_response`, `empty_output`, `content_policy_violation`). */
  code?: string
  /** The parsed error body, when fal sent JSON. */
  body?: FalErrorBody
  /** The queue request id, once fal has assigned one. */
  requestId?: string
  /** The underlying error, if any. */
  cause?: unknown
}
