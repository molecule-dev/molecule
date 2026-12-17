/**
 * Replicate image generation provider configuration and public types.
 *
 * @module
 */

import type { AIImageGenerationProvider } from '@molecule/api-ai-image-generation'

/**
 * Which input names the target Replicate model uses. Replicate models each
 * define their own input schema, so the core params are mapped per family:
 *
 * - `'flux'` (default): `aspect_ratio`, `num_outputs`, `num_inference_steps`,
 *   `guidance`, `seed`, `output_format` (`webp` | `jpg` | `png`). Fits the
 *   FLUX family and most newer models that take `aspect_ratio`.
 * - `'sdxl'`: `width`, `height`, `num_outputs`, `num_inference_steps`,
 *   `guidance_scale`, `negative_prompt`, `seed`. Fits Stable Diffusion XL-style
 *   models.
 */
export type ReplicateInputDialect = 'flux' | 'sdxl'

/**
 * Why a Replicate call failed, as carried by `ReplicateImageError.reason`:
 *
 * - `'http'`: Replicate (or the output file host) answered a non-2xx status.
 * - `'network'`: the request never got an answer (DNS, connection reset, TLS).
 * - `'timeout'`: the prediction did not finish within `timeoutMs`.
 * - `'prediction_failed'`: the prediction ended with status `failed`.
 * - `'prediction_canceled'`: the prediction ended with status `canceled` or `aborted`.
 * - `'invalid_output'`: a 2xx answer that is not a prediction, or a prediction
 *   that succeeded without any image URL.
 */
export type ReplicateFailureReason =
  'http' | 'network' | 'timeout' | 'prediction_failed' | 'prediction_canceled' | 'invalid_output'

/**
 * The parsed body of a non-2xx Replicate API answer (an RFC 7807 problem
 * document: `{ title, detail, status }`). Fields the body did not carry are
 * `undefined`.
 */
export interface ReplicateErrorBody {
  /** Short summary of the problem (e.g. `'Unauthenticated'`). */
  title?: string
  /** Human-readable explanation of the problem. */
  detail?: string
  /** The HTTP status Replicate repeated in the body. */
  status?: number
}

/**
 * Options for building a `ReplicateImageError`.
 */
export interface ReplicateImageErrorOptions {
  /** Why the call failed. */
  reason: ReplicateFailureReason
  /** Replicate's error title (HTTP errors) or a bond-specific code such as `'download_failed'`. */
  code?: string
  /** The parsed error body of a non-2xx Replicate API answer. */
  body?: ReplicateErrorBody
  /** The prediction the failure belongs to, once one was created. */
  predictionId?: string
  /** The underlying error, if any. */
  cause?: unknown
}

/**
 * The provider `createProvider()` returns: an `AIImageGenerationProvider` whose
 * `generateImage` is always present, so code holding this bond (not a provider
 * read back through `getProvider()`) calls it without a check.
 */
export type ReplicateImageProvider = AIImageGenerationProvider &
  Required<Pick<AIImageGenerationProvider, 'generateImage'>>

/**
 * Configuration for the Replicate image generation provider. Every field is
 * optional; env-backed fields fall back to their env var, read on each call
 * (never at import time).
 */
export interface ReplicateImageGenerationConfig {
  /** Replicate API token. Defaults to the `REPLICATE_API_TOKEN` env var (required). */
  apiKey?: string
  /**
   * Default model: `owner/name` (an official model, which runs its latest
   * version), `owner/name:version`, or a bare 64-character version id.
   * Defaults to `REPLICATE_IMAGE_MODEL`, then `black-forest-labs/flux-schnell`.
   */
  defaultModel?: string
  /**
   * API base URL including the `/v1` path. Defaults to `REPLICATE_BASE_URL`,
   * then `https://api.replicate.com/v1`.
   */
  baseUrl?: string
  /** Input names of the target model family. Defaults to `'flux'`. */
  inputDialect?: ReplicateInputDialect
  /**
   * Extra model inputs sent with every prediction (e.g. `{ go_fast: true,
   * megapixels: '1', output_quality: 90 }`). Inputs mapped from the call's own
   * params win over these.
   */
  defaultInput?: Record<string, unknown>
  /**
   * Total time budget for one call (create, wait, poll and any download), in
   * milliseconds. Defaults to 300000 (5 minutes). A prediction still running
   * at the deadline is canceled.
   */
  timeoutMs?: number
  /** Delay between status polls once the `Prefer: wait` window ends, in milliseconds. Defaults to 1000. */
  pollIntervalMs?: number
}
