/**
 * molecule.dev hosted embeddings provider.
 *
 * Calls `POST <servicesUrl>/embeddings/embed` with the project's API key. The
 * request and response are the `@molecule/api-ai-embeddings` core's own
 * `EmbedParams` / `EmbeddingResult`, so this bond is a thin client: it splits
 * large inputs into requests the service accepts, sums usage, and turns error
 * responses into errors that say what to do.
 *
 * @module
 */

import type {
  AIEmbeddingsProvider,
  EmbeddingResult,
  EmbedParams,
} from '@molecule/api-ai-embeddings'

import type { MoleculeEmbeddingsConfig } from './types.js'

/** Default hosted services base URL. */
export const DEFAULT_SERVICES_URL = 'https://api.molecule.dev/api/v1/services'

/**
 * Validates the hosted-services base URL and strips trailing slashes.
 *
 * The project API key rides as a Bearer token on every call, so a plain-http
 * base URL must never send it across the PUBLIC internet in cleartext.
 * Mirroring the docker sandbox bond's plain-TCP production refusal, non-https
 * URLs are refused unless the host is loopback (a self-hosted services
 * instance for local development) or a PRIVATE-network endpoint — RFC 1918
 * addresses and `*.docker.internal` — which is how an in-sandbox app reaches
 * its platform's hosted-services gateway (`http://host.docker.internal:…`),
 * traffic that never leaves the host's virtual network. Public cleartext is
 * still refused. Duplicated across the molecule service bonds on purpose:
 * they are independent published packages with no shared runtime dependency.
 *
 * @param raw - The configured or defaulted base URL.
 * @returns The validated base URL, without trailing slashes.
 * @throws {Error} When the URL is not https and not loopback/private http.
 */
function resolveServicesUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, '')
  if (!URL.canParse(trimmed)) {
    throw new Error('MOLECULE_SERVICES_URL must be an absolute HTTPS URL.')
  }
  const parsed = new URL(trimmed)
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

/**
 * Per-request limits of the hosted service. Larger inputs are split into
 * several requests by this provider, never sent whole.
 */
export const SERVICE_LIMITS = {
  maxInputs: 256,
  maxCharsPerInput: 32_000,
  maxTotalChars: 400_000,
} as const

/** Error thrown for a refused or failed hosted-service call. */
export class MoleculeServiceError extends Error {
  /** HTTP status from molecule.dev. */
  readonly status: number
  /** Stable error key from molecule.dev, e.g. `broker.error.budgetExceeded`. */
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
  401: 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:embeddings" scope, and not revoked.',
  402: "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another embeddings provider.",
  429: 'Too many requests for this project right now. Slow down and retry.',
  503: 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.',
}

const SERVICE_ERROR_KEYS = new Set([
  'hostedServices.error.invalidInput',
  'hostedServices.error.inputTooLarge',
  'hostedServices.error.tokenInvalid',
  'hostedServices.error.invalidResponse',
  'broker.error.capacityPaused',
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

/**
 * Split inputs into batches that each fit the service's per-request limits.
 *
 * @param inputs - The texts to embed.
 * @returns Batches in order.
 */
export function batchInputs(inputs: string[]): string[][] {
  const batches: string[][] = []
  let current: string[] = []
  let chars = 0
  for (const text of inputs) {
    if (text.length > SERVICE_LIMITS.maxCharsPerInput) {
      throw new MoleculeServiceError(
        `One input is ${text.length} characters; the hosted service accepts at most ${SERVICE_LIMITS.maxCharsPerInput} per input. Split long documents into chunks before embedding.`,
        413,
        'hostedServices.error.inputTooLarge',
      )
    }
    if (
      current.length > 0 &&
      (current.length >= SERVICE_LIMITS.maxInputs ||
        chars + text.length > SERVICE_LIMITS.maxTotalChars)
    ) {
      batches.push(current)
      current = []
      chars = 0
    }
    current.push(text)
    chars += text.length
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * Embeddings through molecule.dev's hosted service.
 */
export class MoleculeEmbeddingsProvider implements AIEmbeddingsProvider {
  readonly name = 'molecule'

  private readonly apiKey: string
  private readonly servicesUrl: string
  private readonly defaultModel: string
  private readonly defaultDimensions: number | undefined
  private readonly timeoutMs: number

  /**
   * Create the provider.
   *
   * @param config - Options; each falls back to its env var.
   */
  constructor(config: MoleculeEmbeddingsConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.MOLECULE_API_KEY ?? ''
    this.servicesUrl = resolveServicesUrl(
      config.servicesUrl ?? process.env.MOLECULE_SERVICES_URL ?? DEFAULT_SERVICES_URL,
    )
    this.defaultModel = config.defaultModel ?? 'text-embedding-3-small'
    this.defaultDimensions = config.dimensions
    this.timeoutMs = config.timeoutMs ?? 60_000
  }

  /**
   * Embed one or more texts. Inputs beyond one request's limits are sent as
   * several requests, in order, and their usage is summed.
   *
   * @param params - Input text(s), model and dimensions.
   * @returns Vectors in input order, the model that served them, and usage.
   */
  async embed(params: EmbedParams): Promise<EmbeddingResult> {
    if (!this.apiKey) {
      throw new MoleculeServiceError(
        'Set MOLECULE_API_KEY to use hosted embeddings.',
        401,
        'hostedServices.error.tokenInvalid',
      )
    }
    const inputs = typeof params.input === 'string' ? [params.input] : params.input
    if (inputs.length === 0)
      return {
        embeddings: [],
        model: params.model ?? this.defaultModel,
        usage: { promptTokens: 0, totalTokens: 0 },
      }

    const model = params.model ?? this.defaultModel
    const dimensions = params.dimensions ?? this.defaultDimensions
    const result: EmbeddingResult = {
      embeddings: [],
      model,
      usage: { promptTokens: 0, totalTokens: 0 },
    }
    for (const batch of batchInputs(inputs)) {
      const part = await this.request({
        input: batch,
        model,
        ...(dimensions ? { dimensions } : {}),
      })
      result.embeddings.push(...part.embeddings)
      result.model = part.model
      result.usage.promptTokens += part.usage.promptTokens
      result.usage.totalTokens += part.usage.totalTokens
    }
    return result
  }

  /**
   * Embed a single query string.
   *
   * @param text - The query.
   * @returns Its vector.
   */
  async embedQuery(text: string): Promise<number[]> {
    const { embeddings } = await this.embed({ input: text })
    return embeddings[0]
  }

  /**
   * Embed many documents.
   *
   * @param texts - The documents.
   * @returns One vector per document, in order.
   */
  async embedDocuments(texts: string[]): Promise<number[][]> {
    const { embeddings } = await this.embed({ input: texts })
    return embeddings
  }

  /** One POST to the hosted service. */
  private async request(body: {
    input: string[]
    model: string
    dimensions?: number
  }): Promise<EmbeddingResult> {
    let response: Response
    try {
      response = await fetch(`${this.servicesUrl}/embeddings/embed`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (_error) {
      throw new MoleculeServiceError('The hosted embeddings service returned HTTP 502.', 502)
    }
    let data: unknown
    try {
      const limit = response.ok ? 64_000_000 : 8192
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
    } catch (_error) {
      if (response.ok) {
        throw new MoleculeServiceError('The hosted embeddings service returned HTTP 502.', 502)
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
        HINTS[response.status] ?? `The hosted embeddings service returned HTTP ${response.status}.`,
        response.status,
        key,
        undefined,
        retryAfter(response.headers.get('retry-after')),
      )
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new MoleculeServiceError(
        'The hosted embeddings response must be an object.',
        502,
        'hostedServices.error.upstreamFailed',
      )
    }
    const result = data as Partial<EmbeddingResult>
    const vectors = result.embeddings
    if (
      !Array.isArray(vectors) ||
      vectors.length !== body.input.length ||
      vectors.some(
        (vector) =>
          !Array.isArray(vector) ||
          vector.length === 0 ||
          vector.some((value) => typeof value !== 'number' || !Number.isFinite(value)),
      )
    ) {
      throw new MoleculeServiceError(
        'The hosted embeddings response contained invalid vectors.',
        502,
        'hostedServices.error.invalidResponse',
      )
    }
    const { promptTokens, totalTokens } = result.usage ?? {}
    return {
      embeddings: vectors,
      model: typeof result.model === 'string' ? result.model : body.model,
      usage: {
        promptTokens:
          typeof promptTokens === 'number' && Number.isInteger(promptTokens) && promptTokens >= 0
            ? promptTokens
            : 0,
        totalTokens:
          typeof totalTokens === 'number' && Number.isInteger(totalTokens) && totalTokens >= 0
            ? totalTokens
            : 0,
      },
    }
  }
}

/**
 * Create a hosted embeddings provider.
 *
 * @param config - Options; each falls back to its env var.
 * @returns An `AIEmbeddingsProvider` backed by molecule.dev.
 */
export function createProvider(config?: MoleculeEmbeddingsConfig): AIEmbeddingsProvider {
  return new MoleculeEmbeddingsProvider(config)
}
