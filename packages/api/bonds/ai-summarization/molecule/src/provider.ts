/**
 * molecule.dev hosted AI summarization.
 *
 * `summarize` calls `POST <servicesUrl>/summarization/summarize` with the
 * project's API key. The response is the core's `SummarizeResult`.
 *
 * @module
 */

import type {
  AISummarizationProvider,
  SummarizeInput,
  SummarizeResult,
} from '@molecule/api-ai-summarization'

import type { MoleculeSummarizationConfig } from './types.js'

/** Default hosted services base URL. */
export const DEFAULT_SERVICES_URL = 'https://api.molecule.dev/api/v1/services'

/**
 * Validates the hosted-services base URL and strips trailing slashes.
 *
 * The project API key rides as a Bearer token on every call, so a plain-http
 * base URL must never send it across the PUBLIC internet in cleartext.
 * Non-https URLs are refused unless the host is loopback (a self-hosted
 * services instance for local development) or a PRIVATE-network endpoint —
 * RFC 1918 addresses and `*.docker.internal` — which is how an in-sandbox app
 * reaches its platform's hosted-services gateway
 * (`http://host.docker.internal:…`). Duplicated across the molecule service
 * bonds on purpose: they are independent published packages with no shared
 * runtime dependency.
 *
 * @param raw - The configured or defaulted base URL.
 * @returns The validated base URL, without trailing slashes.
 * @throws {Error} When the URL is not https and not loopback/private http.
 */
function resolveServicesUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (_error) {
    // Configuration URLs can carry private information.
    throw new Error('MOLECULE_SERVICES_URL must be an absolute HTTPS URL.')
  }
  const host = parsed.hostname.toLowerCase()
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('An HTTP(S) base URL without credentials or a query is required')
  }
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isPrivateHttpHost(host))) {
    return trimmed
  }
  throw new Error('MOLECULE_SERVICES_URL requires HTTPS or a private HTTP endpoint.')
}

/**
 * Whether a plain-http URL to this host never leaves a trusted network.
 *
 * @param host - Lowercased URL hostname.
 * @returns True when plain http to this host is a private-network hop.
 */
function isPrivateHttpHost(host: string): boolean {
  if (host === 'localhost' || host === '[::1]' || host === '::1') {
    return true
  }
  if (host === 'host.docker.internal' || host.endsWith('.docker.internal')) return true
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!octets) return false
  const [a, b, c, d] = octets.slice(1).map(Number)
  if ([a, b, c, d].some((n) => n > 255)) return false
  if (a === 10 || a === 127) return true
  if (a === 172) return b >= 16 && b <= 31
  if (a === 192) return b === 168
  return false
}

/** Per-request limits of the hosted service (mirrored for local refusal). */
export const SUMMARIZATION_SERVICE_LIMITS = {
  maxTextChars: 100_000,
  maxWords: 500,
  maxLength: 1000,
  maxSentences: 10,
  maxAttempts: 5,
  maxFocusChars: 2_000,
} as const

/** Error thrown for a refused or failed hosted-service call. */
export class MoleculeServiceError extends Error {
  /** HTTP status from molecule.dev. */
  readonly status: number
  /** Stable error key from molecule.dev. */
  readonly errorKey: string | undefined
  readonly retryAfterSeconds: number | undefined

  /**
   * Create the error.
   *
   * @param message - Human-readable message.
   * @param status - HTTP status.
   * @param errorKey - Stable error key, when the service sent one.
   * @param cause - The underlying error, if any.
   * @param retryAfterSeconds - Retry delay reported by the service.
   */
  constructor(
    message: string,
    status: number,
    errorKey?: string,
    cause?: unknown,
    retryAfterSeconds?: number,
  ) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'MoleculeServiceError'
    this.status = status
    this.errorKey = errorKey
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/** What to tell the developer for each refusal the service can return. */
const HINTS: Record<number, string> = {
  401: 'Check MOLECULE_API_KEY and its broker or broker:ai-summarization scope.',
  402: "The project's included summarization allowance is exhausted.",
  413: 'Summarization input exceeds the 100,000 character limit.',
  429: 'The project is making too many requests. Retry after the rate limit.',
  503: 'The summarization service is temporarily unavailable.',
}

const SERVICE_ERROR_KEYS = new Set([
  'hostedServices.error.invalidInput',
  'hostedServices.error.inputTooLarge',
  'hostedServices.error.tokenInvalid',
  'hostedServices.error.invalidResponse',
  'hostedServices.error.allowance',
  'broker.error.budgetExceeded',
  'broker.error.rateLimited',
  'broker.error.disabled',
  'broker.error.scopeInsufficient',
])

/**
 * Resolve the service's optional retry hint.
 * @param value - Retry-After in seconds or as an HTTP date.
 * @returns The nonnegative retry delay, if valid.
 */
function retryAfter(value: string | null): number | undefined {
  if (!value?.trim()) return undefined
  const number = Number(value)
  const seconds = Number.isNaN(number)
    ? Math.max(0, (Date.parse(value) - Date.now()) / 1000)
    : number
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined
}

/** Formats for the summary. */
const FORMATS = ['paragraph', 'bullets', 'tldr'] as const

/**
 * AI summarization provider backed by molecule.dev's hosted service.
 *
 * The model is the SERVICE's choice — `SummarizeInput.model` and
 * `SummarizeInput.provider` (a self-hosted bond's ai-provider selectors) are
 * not forwarded, so a call that sets them keeps running on the hosted default
 * instead of failing.
 */
export class MoleculeSummarizationProvider implements AISummarizationProvider {
  readonly name = 'molecule'

  private readonly apiKey: string
  private readonly servicesUrl: string
  private readonly timeoutMs: number

  /**
   * Create the provider.
   *
   * @param config - Options; each falls back to its env var.
   */
  constructor(config: MoleculeSummarizationConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.MOLECULE_API_KEY ?? ''
    this.servicesUrl = resolveServicesUrl(
      config.servicesUrl ?? process.env.MOLECULE_SERVICES_URL ?? DEFAULT_SERVICES_URL,
    )
    this.timeoutMs = config.timeoutMs ?? 60_000
  }

  /**
   * Summarize the text.
   *
   * @param input - The source text plus optional shape/length/focus controls.
   * @returns The summary and metering metadata.
   */
  async summarize(input: SummarizeInput): Promise<SummarizeResult> {
    const limits = SUMMARIZATION_SERVICE_LIMITS
    if (typeof input.text !== 'string' || input.text.length === 0) {
      throw new MoleculeServiceError(
        '"text" must be non-empty text.',
        400,
        'hostedServices.error.invalidInput',
      )
    }
    if (input.text.length > limits.maxTextChars) {
      throw new MoleculeServiceError(
        `The text is ${input.text.length} characters; the limit is ${limits.maxTextChars}. ${HINTS[413]}`,
        413,
        'hostedServices.error.inputTooLarge',
      )
    }
    for (const [field, max] of [
      ['maxWords', limits.maxWords],
      ['maxLength', limits.maxLength],
      ['sentences', limits.maxSentences],
      ['attempts', limits.maxAttempts],
    ] as const) {
      const value = input[field]
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value))) {
        throw new MoleculeServiceError(
          `"${field}" must be an integer.`,
          400,
          'hostedServices.error.invalidInput',
        )
      }
      if (value !== undefined && (value < 1 || value > max)) {
        throw new MoleculeServiceError(
          `"${field}" must be between 1 and ${max}.`,
          400,
          'hostedServices.error.invalidInput',
        )
      }
    }
    if (
      input.focus !== undefined &&
      (typeof input.focus !== 'string' || input.focus.length > limits.maxFocusChars)
    ) {
      throw new MoleculeServiceError(
        `"focus" must be text of up to ${limits.maxFocusChars} characters.`,
        400,
        'hostedServices.error.invalidInput',
      )
    }
    if (input.format !== undefined && !(FORMATS as readonly string[]).includes(input.format)) {
      throw new MoleculeServiceError(
        `"format" must be one of: ${FORMATS.join(', ')}.`,
        400,
        'hostedServices.error.invalidInput',
      )
    }
    const body: Record<string, unknown> = {
      text: input.text,
      ...(input.maxLength !== undefined ? { maxLength: input.maxLength } : {}),
      ...(input.maxWords !== undefined ? { maxWords: input.maxWords } : {}),
      ...(input.sentences !== undefined ? { sentences: input.sentences } : {}),
      ...(input.attempts !== undefined ? { attempts: input.attempts } : {}),
      ...(input.format !== undefined ? { format: input.format } : {}),
      ...(input.focus !== undefined ? { focus: input.focus } : {}),
    }
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(this.timeoutMs)])
      : AbortSignal.timeout(this.timeoutMs)
    return this.request(body, signal, input.signal)
  }

  /** One POST to the hosted service. */
  private async request(
    body: Record<string, unknown>,
    signal: AbortSignal,
    callerSignal?: AbortSignal,
  ): Promise<SummarizeResult> {
    if (!this.apiKey) {
      throw new MoleculeServiceError(
        'Set MOLECULE_API_KEY to use hosted summarization.',
        401,
        'hostedServices.error.tokenInvalid',
      )
    }
    let response: Response
    try {
      response = await fetch(`${this.servicesUrl}/summarization/summarize`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal,
      })
    } catch (error) {
      if (callerSignal?.aborted) throw error
      throw new MoleculeServiceError('The hosted summarization service returned HTTP 502.', 502)
    }
    let data: unknown
    try {
      const limit = response.ok ? 8_388_608 : 8192
      let bytes = 0
      const bounded = response.body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength
            if (bytes > limit)
              controller.error(new Error('Hosted response exceeded the size limit.'))
            else controller.enqueue(chunk)
          },
        }),
      )
      data = await new Response(bounded).json()
    } catch (error) {
      if (callerSignal?.aborted) throw error
      if (response.ok) {
        throw new MoleculeServiceError('The hosted summarization service returned HTTP 502.', 502)
      }
      // The status and retry hint are sufficient for a non-JSON upstream failure.
    }
    if (!response.ok) {
      const err = (typeof data === 'object' && data !== null ? data : {}) as {
        errorKey?: unknown
        code?: unknown
      }
      const key = [err.errorKey, err.code].find(
        (value): value is string => typeof value === 'string' && SERVICE_ERROR_KEYS.has(value),
      )
      throw new MoleculeServiceError(
        HINTS[response.status] ??
          `The hosted summarization service returned HTTP ${response.status}.`,
        response.status,
        key,
        undefined,
        retryAfter(response.headers.get('retry-after')),
      )
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new MoleculeServiceError(
        'The hosted summarization response must be an object.',
        502,
        'hostedServices.error.upstreamFailed',
      )
    }
    if (typeof (data as { summary?: unknown }).summary !== 'string') {
      throw new MoleculeServiceError(
        'The service returned no summary text.',
        502,
        'hostedServices.error.invalidResponse',
      )
    }
    return data as SummarizeResult
  }
}

/**
 * Create a hosted AI summarization provider.
 *
 * @param config - Options; each falls back to its env var.
 * @returns An `AISummarizationProvider` backed by molecule.dev.
 */
export function createProvider(config?: MoleculeSummarizationConfig): AISummarizationProvider {
  return new MoleculeSummarizationProvider(config)
}
