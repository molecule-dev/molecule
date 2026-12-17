/**
 * Replicate implementation of AIImageGenerationProvider.
 *
 * Runs Replicate predictions over the HTTP API with the global `fetch`:
 * `POST /models/{owner}/{name}/predictions` for an official model (or
 * `POST /predictions` with a `version` for a pinned version) with
 * `Prefer: wait`, then polls `GET /predictions/{id}` until the prediction
 * reaches a terminal status, and normalizes its output URLs to
 * `GeneratedImage`s.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  AIImageGenerationProvider,
  GeneratedImage,
  GenerateImageParams,
  ImageGenerateParams,
  ImageGenerationResult,
  ImageResponseFormat,
} from '@molecule/api-ai-image-generation'
import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  ReplicateErrorBody,
  ReplicateFailureReason,
  ReplicateImageErrorOptions,
  ReplicateImageGenerationConfig,
  ReplicateImageProvider,
  ReplicateInputDialect,
} from './types.js'

const logger = getLogger()

/** Replicate's HTTP API base URL (v1). Override with `REPLICATE_BASE_URL`. */
export const REPLICATE_DEFAULT_BASE_URL = 'https://api.replicate.com/v1'

/** Default image model — FLUX.1 [schnell]. Override with `REPLICATE_IMAGE_MODEL`. */
export const REPLICATE_DEFAULT_IMAGE_MODEL = 'black-forest-labs/flux-schnell'

/** Default total time budget for one call (create, wait, poll, download), in milliseconds. */
export const REPLICATE_DEFAULT_TIMEOUT_MS = 300_000

/** Default delay between status polls, in milliseconds. */
export const REPLICATE_DEFAULT_POLL_INTERVAL_MS = 1_000

/**
 * The `aspect_ratio` values FLUX models on Replicate accept. The `flux` input
 * dialect maps a `WIDTHxHEIGHT` size onto the closest one.
 */
export const REPLICATE_FLUX_ASPECT_RATIOS = [
  '1:1',
  '16:9',
  '21:9',
  '3:2',
  '2:3',
  '4:5',
  '5:4',
  '3:4',
  '4:3',
  '9:16',
  '9:21',
] as const

/** Bond id reported to `trackBondFailure`. */
const BOND_ID = 'ai-image-generation-replicate'

/** Longest `Prefer: wait` window Replicate honors, in seconds. */
const MAX_WAIT_SECONDS = 60

/** How many times a rate-limited (429) prediction create is retried. */
const MAX_CREATE_RETRIES = 2

/** Time budget for the best-effort cancel of a timed-out prediction, in milliseconds. */
const CANCEL_TIMEOUT_MS = 10_000

/** Prediction statuses after which the prediction never changes again. */
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'canceled', 'aborted'])

/** File extensions of Replicate output URLs mapped to their MIME types. */
const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
}

/** Telemetry error names for every failure reason other than `'http'`. */
const FAILURE_NAMES: Record<Exclude<ReplicateFailureReason, 'http'>, string> = {
  network: 'ReplicateNetworkError',
  timeout: 'ReplicateTimeout',
  prediction_failed: 'ReplicatePredictionFailed',
  prediction_canceled: 'ReplicatePredictionCanceled',
  invalid_output: 'ReplicateInvalidOutput',
}

/**
 * A failed Replicate call: a non-2xx answer, an unreachable API, a prediction
 * that failed, was canceled or ran past `timeoutMs`, or an answer with no
 * usable image.
 *
 * `status` is the HTTP status Replicate answered (0 when it was unreachable or
 * the time budget ran out; 502 when a prediction failed, was canceled or
 * produced no image), `code` is Replicate's error title for HTTP errors (or
 * `'download_failed'` when an output file could not be downloaded), `body` is
 * the parsed error body, `reason` classifies the failure, and `predictionId`
 * names the prediction once one exists. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: Replicate's status describes OUR request to
 * Replicate (a 401 is a bad token, a 422 an input the model rejects), not the
 * caller's request to the app, so the API middleware must answer its generic
 * 500 rather than echo it.
 */
export class ReplicateImageError extends Error {
  /** HTTP status of the Replicate answer; 0 for a network failure or timeout, 502 for an unusable prediction. */
  readonly status: number
  /** Replicate's error title, or a bond-specific code, when there is one. */
  readonly code: string | undefined
  /** The parsed error body of a non-2xx Replicate API answer. */
  readonly body: ReplicateErrorBody | undefined
  /** Why the call failed. */
  readonly reason: ReplicateFailureReason
  /** The prediction the failure belongs to, once one was created. */
  readonly predictionId: string | undefined

  /**
   * Builds the error.
   *
   * @param message - Human-readable message.
   * @param status - HTTP status (0 for a network failure or timeout, 502 for an unusable prediction).
   * @param options - Reason, code, body, prediction id and cause.
   */
  constructor(message: string, status: number, options: ReplicateImageErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ReplicateImageError'
    this.status = status
    this.code = options.code
    this.body = options.body
    this.reason = options.reason
    this.predictionId = options.predictionId
  }
}

/** A Replicate prediction, narrowed to the fields this bond reads. */
interface ReplicatePrediction {
  id: string
  status: string
  output?: unknown
  error?: unknown
}

/** Where a model identifier sends the create request. */
type ModelRef =
  { kind: 'model'; owner: string; name: string } | { kind: 'version'; version: string }

/** Configuration resolved at call time. */
interface ResolvedConfig {
  apiKey: string
  baseUrl: string
  defaultModel: string
  defaultInput: Record<string, unknown>
  timeoutMs: number
  pollIntervalMs: number
}

/** Per-call options that shape the normalized result. */
interface RunOptions {
  responseFormat?: ImageResponseFormat
  seed?: number
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
function parseJson(text: string): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error answer to Replicate's problem shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
function toErrorBody(parsed: unknown): ReplicateErrorBody | undefined {
  if (!isRecord(parsed)) return undefined
  return {
    title: typeof parsed.title === 'string' ? parsed.title : undefined,
    detail: typeof parsed.detail === 'string' ? parsed.detail : undefined,
    status: typeof parsed.status === 'number' ? parsed.status : undefined,
  }
}

/**
 * Whether a parsed body is a prediction object.
 *
 * @param value - The parsed response body.
 * @returns `true` when it carries a string `id` and `status`.
 */
function isPrediction(value: unknown): value is ReplicatePrediction {
  return isRecord(value) && typeof value.id === 'string' && typeof value.status === 'string'
}

/**
 * Trims a base URL and strips trailing slashes.
 *
 * @param raw - The configured base URL.
 * @returns The base URL without trailing slashes.
 */
function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

/**
 * Parses a model identifier into where its create request goes.
 *
 * @param model - `owner/name`, `owner/name:version`, or a 64-character version id.
 * @returns The model reference.
 * @throws {TypeError} When the identifier has none of those shapes.
 */
function parseModelRef(model: string): ModelRef {
  const trimmed = model.trim()
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return { kind: 'version', version: trimmed }
  const match = /^([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*)(?::([A-Za-z0-9]+))?$/.exec(trimmed)
  if (!match) {
    throw new TypeError(
      `Replicate model must be "owner/name", "owner/name:version" or a 64-character version id (got "${model}").`,
    )
  }
  const [, owner, name, version] = match
  return version ? { kind: 'version', version } : { kind: 'model', owner, name }
}

/**
 * Validates the prompt.
 *
 * @param prompt - The caller's prompt.
 * @returns The prompt.
 * @throws {TypeError} When the prompt is empty or not a string.
 */
function requirePrompt(prompt: unknown): string {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new TypeError('"prompt" must be a non-empty string.')
  }
  return prompt
}

/**
 * Validates a positive integer param.
 *
 * @param value - The value.
 * @param field - The param name, for the error message.
 * @returns The value.
 * @throws {TypeError} When the value is not a positive integer.
 */
function requirePositiveInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`"${field}" must be a positive integer (got ${String(value)}).`)
  }
  return value
}

/**
 * Validates an integer param that may be zero or negative (a seed).
 *
 * @param value - The value.
 * @param field - The param name, for the error message.
 * @returns The value.
 * @throws {TypeError} When the value is not an integer.
 */
function requireInteger(value: number, field: string): number {
  if (!Number.isInteger(value)) {
    throw new TypeError(`"${field}" must be an integer (got ${String(value)}).`)
  }
  return value
}

/**
 * Validates a finite number param.
 *
 * @param value - The value.
 * @param field - The param name, for the error message.
 * @returns The value.
 * @throws {TypeError} When the value is not a finite number.
 */
function requireFiniteNumber(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`"${field}" must be a finite number (got ${String(value)}).`)
  }
  return value
}

/**
 * Parses a `WIDTHxHEIGHT` size.
 *
 * @param size - The requested size, `'auto'`, or `undefined`.
 * @returns The dimensions, or `undefined` to let the model choose.
 * @throws {TypeError} When the size is neither `WIDTHxHEIGHT` nor `auto`.
 */
function parseSize(size: string | undefined): { width: number; height: number } | undefined {
  if (size === undefined) return undefined
  const trimmed = size.trim().toLowerCase()
  if (trimmed === 'auto') return undefined
  const match = /^(\d+)x(\d+)$/.exec(trimmed)
  const width = match ? Number(match[1]) : 0
  const height = match ? Number(match[2]) : 0
  if (width < 1 || height < 1) {
    throw new TypeError(
      `"size" must be a "WIDTHxHEIGHT" string such as "1024x1024", or "auto" (got "${size}").`,
    )
  }
  return { width, height }
}

/**
 * Picks the FLUX aspect ratio closest to a width and height.
 *
 * @param width - Requested width.
 * @param height - Requested height.
 * @returns One of {@link REPLICATE_FLUX_ASPECT_RATIOS}.
 */
function closestAspectRatio(width: number, height: number): string {
  const target = Math.log(width / height)
  let best: string = REPLICATE_FLUX_ASPECT_RATIOS[0]
  let bestDistance = Number.POSITIVE_INFINITY
  for (const ratio of REPLICATE_FLUX_ASPECT_RATIOS) {
    const [w, h] = ratio.split(':').map(Number)
    const distance = Math.abs(Math.log(w / h) - target)
    if (distance < bestDistance) {
      best = ratio
      bestDistance = distance
    }
  }
  return best
}

/**
 * Maps the core's `ImageGenerateParams` to Replicate model inputs.
 *
 * @param params - The generate params.
 * @param dialect - The target model family's input names.
 * @returns The model inputs.
 * @throws {TypeError} When a param is invalid.
 */
function buildGenerateInput(
  params: ImageGenerateParams,
  dialect: ReplicateInputDialect,
): Record<string, unknown> {
  const input: Record<string, unknown> = { prompt: requirePrompt(params.prompt) }
  if (params.n !== undefined) input.num_outputs = requirePositiveInteger(params.n, 'n')
  const size = parseSize(params.size)
  if (size) {
    if (dialect === 'sdxl') {
      input.width = size.width
      input.height = size.height
    } else {
      input.aspect_ratio = closestAspectRatio(size.width, size.height)
    }
  }
  return input
}

/**
 * Maps the core's Stability-style `GenerateImageParams` to Replicate model inputs.
 *
 * @param params - The generateImage params.
 * @param dialect - The target model family's input names.
 * @returns The model inputs.
 * @throws {TypeError} When a param is invalid.
 */
function buildGenerateImageInput(
  params: GenerateImageParams,
  dialect: ReplicateInputDialect,
): Record<string, unknown> {
  const input: Record<string, unknown> = { prompt: requirePrompt(params.prompt) }
  if (params.count !== undefined) input.num_outputs = requirePositiveInteger(params.count, 'count')
  if (params.seed !== undefined) input.seed = requireInteger(params.seed, 'seed')
  if (params.steps !== undefined) {
    input.num_inference_steps = requirePositiveInteger(params.steps, 'steps')
  }
  if (params.guidanceScale !== undefined) {
    const guidance = requireFiniteNumber(params.guidanceScale, 'guidanceScale')
    input[dialect === 'sdxl' ? 'guidance_scale' : 'guidance'] = guidance
  }
  const width =
    params.width === undefined ? undefined : requirePositiveInteger(params.width, 'width')
  const height =
    params.height === undefined ? undefined : requirePositiveInteger(params.height, 'height')

  if (dialect === 'sdxl') {
    if (params.negativePrompt) input.negative_prompt = params.negativePrompt
    if (width !== undefined) input.width = width
    if (height !== undefined) input.height = height
    return input
  }

  if (params.aspectRatio) {
    input.aspect_ratio = params.aspectRatio
  } else if (width !== undefined && height !== undefined) {
    input.aspect_ratio = closestAspectRatio(width, height)
  }
  if (params.outputFormat) {
    input.output_format = params.outputFormat === 'jpeg' ? 'jpg' : params.outputFormat
  }
  return input
}

/**
 * The `Prefer` header for a create request: `wait` (Replicate's full 60 s
 * window) unless less time is left, so the create returns a prediction id
 * before the client gives up and the prediction can still be canceled.
 *
 * @param remainingMs - Time left in the call's budget.
 * @returns The header value.
 */
function preferHeader(remainingMs: number): string {
  const seconds = Math.floor(remainingMs / 1000) - 1
  return seconds >= MAX_WAIT_SECONDS ? 'wait' : `wait=${Math.max(1, seconds)}`
}

/**
 * Delay before retrying a rate-limited create.
 *
 * @param retryAfter - The `Retry-After` header, if any (seconds).
 * @param attempt - Zero-based attempt number.
 * @returns The delay in milliseconds.
 */
function retryDelayMs(retryAfter: string | null, attempt: number): number {
  const seconds = retryAfter === null || retryAfter.trim() === '' ? Number.NaN : Number(retryAfter)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000)
  return Math.min(1000 * 2 ** attempt, 10_000)
}

/**
 * Resolves after a delay.
 *
 * @param ms - Delay in milliseconds.
 * @returns A promise that resolves after `ms`.
 */
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/**
 * Sends one request, converting a network failure or an exhausted time budget
 * into a `ReplicateImageError`.
 *
 * @param url - Request URL.
 * @param init - Fetch options (without `signal`).
 * @param timeoutMs - Time budget for this request.
 * @returns The response.
 * @throws {ReplicateImageError} With reason `'timeout'` or `'network'`.
 */
async function sendRequest(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  if (timeoutMs <= 0) {
    throw new ReplicateImageError(
      `Replicate request to ${url} was not sent: the call's time budget is spent.`,
      0,
      { reason: 'timeout' },
    )
  }
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new ReplicateImageError(
        `Replicate request to ${url} timed out after ${timeoutMs} ms.`,
        0,
        { reason: 'timeout', cause: error },
      )
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new ReplicateImageError(`Replicate request to ${url} failed: ${detail}`, 0, {
      reason: 'network',
      cause: error,
    })
  }
}

/**
 * Reads a Replicate API answer as a prediction.
 *
 * @param response - The response.
 * @returns The prediction.
 * @throws {ReplicateImageError} On a non-2xx status, an unreadable body, or a
 *   2xx body that is not a prediction.
 */
async function readPrediction(response: Response): Promise<ReplicatePrediction> {
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    if (response.ok) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new ReplicateImageError(`Replicate response body could not be read: ${detail}`, 0, {
        reason: 'network',
        cause: error,
      })
    }
    // Best-effort: the status is what callers key on; an unreadable error
    // body only degrades the detail message.
    text = ''
  }
  const parsed = parseJson(text)

  if (!response.ok) {
    const body = toErrorBody(parsed)
    const detail = body?.detail ?? body?.title ?? (text.trim().slice(0, 300) || 'no response body')
    throw new ReplicateImageError(
      `Replicate API error ${response.status}${body?.title ? ` (${body.title})` : ''}: ${detail}`,
      response.status,
      { reason: 'http', code: body?.title, body },
    )
  }

  if (!isPrediction(parsed)) {
    throw new ReplicateImageError(
      `Replicate API answered HTTP ${response.status} with a body that is not a prediction.`,
      502,
      { reason: 'invalid_output' },
    )
  }
  return parsed
}

/**
 * Whether a poll failure is worth polling again (rate limit, server error or
 * dropped connection) rather than failing the call.
 *
 * @param error - The poll failure.
 * @returns `true` for a transient failure.
 */
function isTransientPollError(error: unknown): boolean {
  if (!(error instanceof ReplicateImageError)) return false
  if (error.reason === 'network') return true
  return error.reason === 'http' && (error.status === 429 || error.status >= 500)
}

/**
 * The image references in a prediction's output: a single URL string, or an
 * array whose string items are URLs (`https:` or `data:`).
 *
 * @param output - The prediction output.
 * @returns The image references, in output order.
 */
function collectOutputRefs(output: unknown): string[] {
  const values: unknown[] = Array.isArray(output) ? output : [output]
  const refs: string[] = []
  for (const value of values) {
    if (typeof value === 'string' && /^(https?:\/\/|data:)/i.test(value.trim())) {
      refs.push(value.trim())
    }
  }
  return refs
}

/**
 * Decodes a `data:` URI output into base64 image data.
 *
 * @param ref - The output reference.
 * @returns The base64 data and MIME type, or `undefined` when `ref` is not a data URI.
 * @throws {TypeError} When the data URI is malformed.
 */
function decodeDataUri(ref: string): { base64: string; mimeType?: string } | undefined {
  if (!/^data:/i.test(ref)) return undefined
  const comma = ref.indexOf(',')
  if (comma < 0) throw new TypeError('Malformed data URI in Replicate output.')
  const [mimeType, ...parameters] = ref.slice(5, comma).split(';')
  const payload = ref.slice(comma + 1)
  const base64 = parameters.some((parameter) => parameter.trim().toLowerCase() === 'base64')
    ? payload.replace(/\s+/g, '')
    : Buffer.from(decodeURIComponent(payload), 'utf8').toString('base64')
  return mimeType.trim() ? { base64, mimeType: mimeType.trim().toLowerCase() } : { base64 }
}

/**
 * Infers an image MIME type from a URL's file extension.
 *
 * @param url - The output URL.
 * @returns The MIME type, or `undefined` when the extension is unknown.
 */
function mimeTypeFromUrl(url: string): string | undefined {
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch (_error) {
    // Intentional: an unparsable URL simply has no known extension.
    return undefined
  }
  const extension = /\.([a-z0-9]+)$/i.exec(pathname)?.[1]?.toLowerCase()
  return extension ? MIME_TYPES_BY_EXTENSION[extension] : undefined
}

/**
 * Whether two URLs share an origin (so the API token may be sent to `url`).
 *
 * @param url - The URL being requested.
 * @param baseUrl - The API base URL.
 * @returns `true` when both have the same origin.
 */
function isSameOrigin(url: string, baseUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(baseUrl).origin
  } catch (_error) {
    // Intentional: an unparsable URL is never treated as the API's origin.
    return false
  }
}

/**
 * The telemetry error name for a failure.
 *
 * @param error - The thrown value.
 * @returns A class-stable error name.
 */
function failureName(error: unknown): string {
  if (!(error instanceof ReplicateImageError)) return 'ReplicateError'
  return error.reason === 'http' ? `ReplicateHttp${error.status}` : FAILURE_NAMES[error.reason]
}

/**
 * Replicate image generation provider that implements the
 * `AIImageGenerationProvider` interface (`generate` and `generateImage`).
 */
class ReplicateImageGenerationProvider implements ReplicateImageProvider {
  readonly name = 'replicate'
  private readonly config: ReplicateImageGenerationConfig
  private readonly dialect: ReplicateInputDialect

  /**
   * Creates the provider. Static options are validated here; the token, base
   * URL and default model are read on every call.
   *
   * @param config - Provider configuration.
   * @throws {TypeError} When `inputDialect`, `timeoutMs` or `pollIntervalMs` is invalid.
   */
  constructor(config: ReplicateImageGenerationConfig = {}) {
    const dialect = config.inputDialect ?? 'flux'
    if (dialect !== 'flux' && dialect !== 'sdxl') {
      throw new TypeError(`"inputDialect" must be "flux" or "sdxl" (got "${String(dialect)}").`)
    }
    if (
      config.timeoutMs !== undefined &&
      (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0)
    ) {
      throw new TypeError(`"timeoutMs" must be a positive number (got ${config.timeoutMs}).`)
    }
    if (
      config.pollIntervalMs !== undefined &&
      (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 0)
    ) {
      throw new TypeError(
        `"pollIntervalMs" must be zero or a positive number (got ${config.pollIntervalMs}).`,
      )
    }
    this.config = config
    this.dialect = dialect
  }

  /**
   * Generate images from a text prompt.
   *
   * @param params - Prompt, model, `n`, `size` and `responseFormat` (`quality` and `style` are not forwarded).
   * @returns The generated images and the model that produced them.
   */
  async generate(params: ImageGenerateParams): Promise<ImageGenerationResult> {
    const input = buildGenerateInput(params, this.dialect)
    return this.run('generate', params.model, input, { responseFormat: params.responseFormat })
  }

  /**
   * Generate images from Stability-style params.
   *
   * @param params - Prompt, model, count, seed, steps, guidance, dimensions or aspect ratio, output format.
   * @returns The generated images and the model that produced them.
   */
  async generateImage(params: GenerateImageParams): Promise<ImageGenerationResult> {
    const input = buildGenerateImageInput(params, this.dialect)
    return this.run('generateImage', params.model, input, { seed: params.seed })
  }

  /**
   * Runs one prediction end to end and reports any failure to telemetry.
   *
   * @param operation - The public operation, for telemetry.
   * @param modelOverride - The call's model, if it set one.
   * @param input - The mapped model inputs.
   * @param options - Result-shaping options.
   * @returns The normalized result.
   */
  private async run(
    operation: 'generate' | 'generateImage',
    modelOverride: string | undefined,
    input: Record<string, unknown>,
    options: RunOptions,
  ): Promise<ImageGenerationResult> {
    try {
      const cfg = this.resolveConfig()
      const model = modelOverride ?? cfg.defaultModel
      const ref = parseModelRef(model)
      const deadline = Date.now() + cfg.timeoutMs
      const created = await this.createPrediction(
        cfg,
        ref,
        { ...cfg.defaultInput, ...input },
        deadline,
      )
      const finished = await this.waitForPrediction(cfg, created, deadline)
      const images = await this.toImages(cfg, finished, options.responseFormat, deadline)
      if (options.seed !== undefined && images.length === 1) images[0].seed = options.seed
      return { images, model }
    } catch (error) {
      trackBondFailure({
        bond: BOND_ID,
        operation,
        error: { name: failureName(error) },
        ...(error instanceof ReplicateImageError && error.code ? { detail: error.code } : {}),
      })
      throw error
    }
  }

  /**
   * Resolves configuration from overrides and env vars, at call time.
   *
   * @returns The resolved configuration.
   * @throws {Error} The tagged `config.notConfigured` error when no API token is set.
   */
  private resolveConfig(): ResolvedConfig {
    const apiKey = (this.config.apiKey ?? process.env.REPLICATE_API_TOKEN ?? '').trim()
    if (!apiKey) {
      throw configNotConfiguredError('REPLICATE_API_TOKEN', 'Replicate image generation')
    }
    return {
      apiKey,
      baseUrl: normalizeBaseUrl(
        this.config.baseUrl ??
          (process.env.REPLICATE_BASE_URL?.trim() || REPLICATE_DEFAULT_BASE_URL),
      ),
      defaultModel:
        this.config.defaultModel ??
        (process.env.REPLICATE_IMAGE_MODEL?.trim() || REPLICATE_DEFAULT_IMAGE_MODEL),
      defaultInput: this.config.defaultInput ?? {},
      timeoutMs: this.config.timeoutMs ?? REPLICATE_DEFAULT_TIMEOUT_MS,
      pollIntervalMs: this.config.pollIntervalMs ?? REPLICATE_DEFAULT_POLL_INTERVAL_MS,
    }
  }

  /**
   * Creates the prediction with `Prefer: wait`. Only a 429 is retried — the
   * prediction was not created — honoring `Retry-After`; any other failure is
   * thrown, because a retried create could run (and bill) the model twice.
   *
   * @param cfg - Resolved configuration.
   * @param ref - Where the model's create request goes.
   * @param input - The model inputs.
   * @param deadline - Epoch ms by which the call must finish.
   * @returns The prediction as Replicate answered it (finished or still running).
   */
  private async createPrediction(
    cfg: ResolvedConfig,
    ref: ModelRef,
    input: Record<string, unknown>,
    deadline: number,
  ): Promise<ReplicatePrediction> {
    const target =
      ref.kind === 'model'
        ? {
            url: `${cfg.baseUrl}/models/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.name)}/predictions`,
            body: { input },
          }
        : { url: `${cfg.baseUrl}/predictions`, body: { version: ref.version, input } }

    for (let attempt = 0; ; attempt++) {
      const remainingMs = deadline - Date.now()
      const response = await sendRequest(
        target.url,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            'Content-Type': 'application/json',
            Prefer: preferHeader(remainingMs),
          },
          body: JSON.stringify(target.body),
        },
        remainingMs,
      )
      if (response.status === 429 && attempt < MAX_CREATE_RETRIES) {
        const delayMs = retryDelayMs(response.headers.get('retry-after'), attempt)
        if (Date.now() + delayMs < deadline) {
          await response.text().catch((_error: unknown) => '')
          await sleep(delayMs)
          continue
        }
      }
      return readPrediction(response)
    }
  }

  /**
   * Polls a prediction until it reaches a terminal status. Transient poll
   * failures are polled through; a prediction still running at the deadline
   * is canceled (best effort) and reported as a timeout.
   *
   * @param cfg - Resolved configuration.
   * @param created - The prediction as the create answered it.
   * @param deadline - Epoch ms by which the call must finish.
   * @returns The succeeded prediction.
   * @throws {ReplicateImageError} When the prediction failed, was canceled, or timed out.
   */
  private async waitForPrediction(
    cfg: ResolvedConfig,
    created: ReplicatePrediction,
    deadline: number,
  ): Promise<ReplicatePrediction> {
    let current = created
    try {
      while (!TERMINAL_STATUSES.has(current.status)) {
        if (Date.now() + cfg.pollIntervalMs >= deadline) {
          throw new ReplicateImageError('poll budget spent', 0, { reason: 'timeout' })
        }
        await sleep(cfg.pollIntervalMs)
        current = await this.pollPrediction(cfg, current, deadline)
      }
    } catch (error) {
      if (error instanceof ReplicateImageError && error.reason === 'timeout') {
        await this.cancelPrediction(cfg, current.id)
        throw new ReplicateImageError(
          `Replicate prediction ${current.id} did not finish within ${cfg.timeoutMs} ms and was canceled.`,
          0,
          { reason: 'timeout', predictionId: current.id, cause: error },
        )
      }
      throw error
    }

    if (current.status === 'succeeded') return current

    const detail =
      typeof current.error === 'string' && current.error
        ? current.error
        : current.error !== undefined && current.error !== null
          ? JSON.stringify(current.error)
          : 'no error message'
    throw new ReplicateImageError(
      `Replicate prediction ${current.id} ${current.status}: ${detail}`,
      502,
      {
        reason: current.status === 'failed' ? 'prediction_failed' : 'prediction_canceled',
        predictionId: current.id,
      },
    )
  }

  /**
   * Fetches a prediction's current state once.
   *
   * @param cfg - Resolved configuration.
   * @param current - The last known state (returned again on a transient failure).
   * @param deadline - Epoch ms by which the call must finish.
   * @returns The prediction's new state.
   */
  private async pollPrediction(
    cfg: ResolvedConfig,
    current: ReplicatePrediction,
    deadline: number,
  ): Promise<ReplicatePrediction> {
    try {
      const response = await sendRequest(
        `${cfg.baseUrl}/predictions/${encodeURIComponent(current.id)}`,
        { method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${cfg.apiKey}` } },
        deadline - Date.now(),
      )
      return await readPrediction(response)
    } catch (error) {
      if (isTransientPollError(error)) return current
      throw error
    }
  }

  /**
   * Cancels a prediction, best effort, so a timed-out call stops running (and
   * billing) on Replicate. Failures are logged, never thrown.
   *
   * @param cfg - Resolved configuration.
   * @param id - The prediction id.
   */
  private async cancelPrediction(cfg: ResolvedConfig, id: string): Promise<void> {
    try {
      const response = await sendRequest(
        `${cfg.baseUrl}/predictions/${encodeURIComponent(id)}/cancel`,
        { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${cfg.apiKey}` } },
        CANCEL_TIMEOUT_MS,
      )
      await response.text().catch((_error: unknown) => '')
      if (!response.ok) {
        logger.warn(
          `Replicate: canceling timed-out prediction ${id} answered HTTP ${response.status}; it may keep running and be billed.`,
        )
      }
    } catch (error) {
      logger.warn(
        `Replicate: could not cancel timed-out prediction ${id}; it may keep running and be billed.`,
        error,
      )
    }
  }

  /**
   * Normalizes a succeeded prediction's output to `GeneratedImage`s.
   *
   * @param cfg - Resolved configuration.
   * @param prediction - The succeeded prediction.
   * @param responseFormat - `'base64'` downloads each URL output.
   * @param deadline - Epoch ms by which the call must finish.
   * @returns One image per output reference, in output order.
   * @throws {ReplicateImageError} When the output carries no image reference.
   */
  private async toImages(
    cfg: ResolvedConfig,
    prediction: ReplicatePrediction,
    responseFormat: ImageResponseFormat | undefined,
    deadline: number,
  ): Promise<GeneratedImage[]> {
    const refs = collectOutputRefs(prediction.output)
    if (refs.length === 0) {
      throw new ReplicateImageError(
        `Replicate prediction ${prediction.id} succeeded without an image URL in its output.`,
        502,
        { reason: 'invalid_output', predictionId: prediction.id },
      )
    }
    return Promise.all(
      refs.map((ref) => this.toImage(cfg, ref, responseFormat, deadline, prediction.id)),
    )
  }

  /**
   * Normalizes one output reference.
   *
   * @param cfg - Resolved configuration.
   * @param ref - An `https:` URL or a `data:` URI.
   * @param responseFormat - `'base64'` downloads a URL output.
   * @param deadline - Epoch ms by which the call must finish.
   * @param predictionId - The prediction id, for error messages.
   * @returns The normalized image.
   * @throws {ReplicateImageError} When a data URI is malformed or a download fails.
   */
  private async toImage(
    cfg: ResolvedConfig,
    ref: string,
    responseFormat: ImageResponseFormat | undefined,
    deadline: number,
    predictionId: string,
  ): Promise<GeneratedImage> {
    let decoded: { base64: string; mimeType?: string } | undefined
    try {
      decoded = decodeDataUri(ref)
    } catch (error) {
      throw new ReplicateImageError(
        `Replicate prediction ${predictionId} returned a malformed data URI.`,
        502,
        { reason: 'invalid_output', predictionId, cause: error },
      )
    }
    if (decoded) return decoded
    if (responseFormat === 'base64') return this.downloadImage(cfg, ref, deadline, predictionId)
    const image: GeneratedImage = { url: ref }
    const mimeType = mimeTypeFromUrl(ref)
    if (mimeType) image.mimeType = mimeType
    return image
  }

  /**
   * Downloads an output file as base64. The API token is sent only when the
   * file lives on the API's own origin — never to a delivery host.
   *
   * @param cfg - Resolved configuration.
   * @param url - The output file URL.
   * @param deadline - Epoch ms by which the call must finish.
   * @param predictionId - The prediction id, for error messages.
   * @returns The image as base64 with its MIME type.
   * @throws {ReplicateImageError} When the download fails.
   */
  private async downloadImage(
    cfg: ResolvedConfig,
    url: string,
    deadline: number,
    predictionId: string,
  ): Promise<GeneratedImage> {
    const headers: Record<string, string> = isSameOrigin(url, cfg.baseUrl)
      ? { Authorization: `Bearer ${cfg.apiKey}` }
      : {}
    const response = await sendRequest(url, { method: 'GET', headers }, deadline - Date.now())
    if (!response.ok) {
      await response.text().catch((_error: unknown) => '')
      throw new ReplicateImageError(
        `Replicate output download for prediction ${predictionId} failed with HTTP ${response.status}.`,
        response.status,
        { reason: 'http', code: 'download_failed', predictionId },
      )
    }
    let bytes: ArrayBuffer
    try {
      bytes = await response.arrayBuffer()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new ReplicateImageError(
        `Replicate output download for prediction ${predictionId} was interrupted: ${detail}`,
        0,
        { reason: 'network', predictionId, cause: error },
      )
    }
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    const mimeType = contentType?.startsWith('image/') ? contentType : mimeTypeFromUrl(url)
    const image: GeneratedImage = { base64: Buffer.from(bytes).toString('base64') }
    if (mimeType) image.mimeType = mimeType
    return image
  }
}

/**
 * Creates a Replicate image generation provider.
 *
 * @param config - Optional overrides (API token, default model, base URL, input dialect, default inputs, timeouts).
 * @returns A provider backed by the Replicate Predictions API, with `generateImage` always present.
 * @throws {TypeError} When `inputDialect`, `timeoutMs` or `pollIntervalMs` is invalid.
 */
export function createProvider(config?: ReplicateImageGenerationConfig): ReplicateImageProvider {
  return new ReplicateImageGenerationProvider(config)
}

/**
 * The default provider, configured from env vars on each call (wire with
 * `setProvider(provider)`). Safe to import before secrets are loaded.
 */
export const provider: AIImageGenerationProvider = createProvider()
