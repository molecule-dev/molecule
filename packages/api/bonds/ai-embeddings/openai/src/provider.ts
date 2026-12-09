/**
 * OpenAI implementation of AIEmbeddingsProvider.
 *
 * Uses the OpenAI Embeddings API to generate vector embeddings
 * from text inputs. Supports text-embedding-3-small, text-embedding-3-large,
 * and text-embedding-ada-002 models.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  AIEmbeddingsProvider,
  EmbeddingResult,
  EmbedParams,
} from '@molecule/api-ai-embeddings'

import type { OpenaiEmbeddingsConfig } from './types.js'

/** Shape of a single embedding object in the OpenAI API response. */
interface OpenAIEmbeddingObject {
  object: 'embedding'
  index: number
  embedding: number[]
}

/** Shape of the OpenAI Embeddings API response. */
interface OpenAIEmbeddingsResponse {
  object: 'list'
  data: OpenAIEmbeddingObject[]
  model: string
  usage: {
    prompt_tokens: number
    total_tokens: number
  }
}

const MAX_RESPONSE_BYTES = 170_000_000
const RETRY_STATUSES = new Set([429, 503, 529])

/**
 * Creates a safe diagnostic for a response or transport failure.
 * @param message - Public error text that excludes vendor data.
 * @returns The error to report to the caller.
 */
function embeddingRequestError(message: string): Error {
  return new Error(message)
}

/**
 * Convert a retry hint to a bounded delay.
 * @param value - Retry-After as seconds or an HTTP date.
 * @param attempt - Attempt number, starting at zero.
 * @returns A delay in milliseconds.
 */
function retryDelay(value: string | null, attempt: number): number {
  if (value?.trim()) {
    const numeric = Number(value)
    const seconds = Number.isNaN(numeric)
      ? Math.max(0, (Date.parse(value) - Date.now()) / 1000)
      : numeric
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), 60) * 1000
  }
  return 1000 * 2 ** attempt
}

/**
 * Decode a successful response without exposing malformed vendor data.
 * @param response - The HTTP response with embeddings.
 * @returns The JSON response object.
 */
async function readPayload(response: Response): Promise<Partial<OpenAIEmbeddingsResponse>> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Embedding response was not a JSON object.')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parts: string[] = []
  let bytes = 0
  let parsed: unknown
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch((_error) => {
          // A failed close cannot make an oversized response valid.
        })
        throw new RangeError('Vendor JSON response exceeded the size limit.')
      }
      parts.push(decoder.decode(chunk.value, { stream: true }))
    }
    parts.push(decoder.decode())
    parsed = JSON.parse(parts.join(''))
  } catch (error) {
    if (error instanceof RangeError) throw error
    // Decode and parser errors can quote private response content.
    throw embeddingRequestError('Vendor returned invalid JSON.')
  } finally {
    reader.releaseLock()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Embedding response was not a JSON object.')
  }
  return parsed as Partial<OpenAIEmbeddingsResponse>
}

/**
 * OpenAI embeddings provider that implements the `AIEmbeddingsProvider` interface
 * using the OpenAI Embeddings API with support for configurable models, dimensions,
 * and automatic batching.
 */
class OpenaiEmbeddingsProvider implements AIEmbeddingsProvider {
  readonly name = 'openai'
  private apiKey: string
  private defaultModel: string
  private baseUrl: string
  private maxBatchSize: number
  private defaultDimensions: number | undefined
  private official: boolean

  /**
   * Creates a new OpenAI embeddings provider.
   *
   * @param config - Provider configuration. API key defaults to OPENAI_API_KEY env var.
   */
  constructor(config: OpenaiEmbeddingsConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.OPENAI_API_KEY ?? ''
    this.defaultModel = config.defaultModel ?? 'text-embedding-3-small'
    const base = (
      config.baseUrl ||
      process.env.OPENAI_BASE_URL ||
      'https://api.openai.com'
    ).replace(/\/+$/u, '')
    const endpoint = URL.parse(base)
    if (
      !endpoint ||
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    ) {
      throw new TypeError('An HTTP(S) base URL without credentials or a query is required')
    }
    this.official = endpoint.hostname === 'api.openai.com'
    this.baseUrl = base.endsWith('/v1') ? base : `${base}/v1`
    this.maxBatchSize = config.maxBatchSize ?? 2048
    if (!Number.isSafeInteger(this.maxBatchSize) || this.maxBatchSize < 1) {
      throw new RangeError('OpenAI embedding batch size must be a positive integer')
    }
    this.defaultDimensions = config.dimensions
  }

  /**
   * Generate embeddings for one or more text inputs via the OpenAI Embeddings API.
   *
   * Automatically batches large input arrays according to `maxBatchSize`.
   * Supports the `dimensions` parameter for text-embedding-3 models.
   *
   * @param params - Embedding parameters including input text(s), model, and dimensions.
   * @returns Embedding vectors with model name and token usage metadata.
   */
  async embed(params: EmbedParams): Promise<EmbeddingResult> {
    const model = params.model ?? this.defaultModel
    const dimensions = params.dimensions ?? this.defaultDimensions
    const inputs = Array.isArray(params.input) ? params.input : [params.input]

    if (inputs.length === 0) {
      return { embeddings: [], model, usage: { promptTokens: 0, totalTokens: 0 } }
    }
    if (!this.apiKey && this.official)
      throw new Error('Set OPENAI_API_KEY to use OpenAI embeddings.')

    // Batch large inputs
    if (inputs.length > this.maxBatchSize) {
      return this.embedBatched(inputs, model, dimensions)
    }

    return this.callApi(inputs, model, dimensions)
  }

  /**
   * Generate a single embedding vector for a query string.
   *
   * @param text - The query text to embed.
   * @returns A single embedding vector.
   */
  async embedQuery(text: string): Promise<number[]> {
    const result = await this.embed({ input: text })
    return result.embeddings[0]
  }

  /**
   * Generate embedding vectors for multiple documents in batch.
   *
   * @param texts - The document texts to embed.
   * @returns An array of embedding vectors, one per document.
   */
  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    const result = await this.embed({ input: texts })
    return result.embeddings
  }

  /**
   * Handles inputs that exceed `maxBatchSize` by splitting into chunks
   * and aggregating results.
   *
   * @param inputs - All input texts.
   * @param model - Model to use.
   * @param dimensions - Optional dimension count.
   * @returns Aggregated embedding result.
   */
  private async embedBatched(
    inputs: string[],
    model: string,
    dimensions: number | undefined,
  ): Promise<EmbeddingResult> {
    const allEmbeddings: number[][] = []
    let totalPromptTokens = 0
    let totalTotalTokens = 0
    let resultModel = model

    for (let i = 0; i < inputs.length; i += this.maxBatchSize) {
      const batch = inputs.slice(i, i + this.maxBatchSize)
      const result = await this.callApi(batch, model, dimensions)
      allEmbeddings.push(...result.embeddings)
      totalPromptTokens += result.usage.promptTokens
      totalTotalTokens += result.usage.totalTokens
      resultModel = result.model
    }

    return {
      embeddings: allEmbeddings,
      model: resultModel,
      usage: { promptTokens: totalPromptTokens, totalTokens: totalTotalTokens },
    }
  }

  /**
   * Makes a single API call to the OpenAI Embeddings endpoint.
   *
   * Implements retry with exponential backoff for rate-limit (429)
   * and service-unavailable (503, 529) responses.
   *
   * @param inputs - Array of texts to embed.
   * @param model - Model identifier.
   * @param dimensions - Optional dimension count for text-embedding-3 models.
   * @returns Parsed embedding result.
   * @throws {Error} on non-retryable API errors.
   */
  private async callApi(
    inputs: string[],
    model: string,
    dimensions: number | undefined,
  ): Promise<EmbeddingResult> {
    const body: Record<string, unknown> = {
      model,
      input: inputs,
      encoding_format: 'float',
    }

    if (dimensions !== undefined) {
      body.dimensions = dimensions
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`

    const MAX_RETRIES = 3
    let response: Response | null = null

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        response = await fetch(`${this.baseUrl}/embeddings`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'manual',
          signal: AbortSignal.timeout(60_000),
        })
      } catch (_error) {
        // Fetch failures can expose private endpoints or headers.
        throw embeddingRequestError('Vendor connection failed.')
      }
      if (response.ok) break
      await response.body?.cancel().catch((_error) => {
        // The original HTTP classification still applies when closing fails.
      })
      if (attempt < MAX_RETRIES && RETRY_STATUSES.has(response.status)) {
        const delay = retryDelay(response.headers.get('retry-after'), attempt)
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
        continue
      }
      break
    }

    if (!response!.ok) {
      const status = response!.status
      const detail = status === 429 ? 'Vendor rate limit' : 'Vendor request failed'
      throw Object.assign(new Error(`${detail} (HTTP ${status}).`), { status })
    }

    const data = await readPayload(response!)
    const embeddings: number[][] = new Array(inputs.length).fill(undefined)
    if (Array.isArray(data.data)) {
      for (const row of data.data) {
        const index = row?.index
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          index >= inputs.length ||
          embeddings[index] !== undefined
        ) {
          throw new Error('OpenAI returned an invalid embedding index.')
        }
        embeddings[index] = row.embedding
      }
    }
    if (
      embeddings.some(
        (vector) => !Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite),
      )
    ) {
      throw new Error('Embedding response contained an invalid dense vector.')
    }
    const tokenCount = (value: unknown): number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0

    return {
      embeddings,
      model: typeof data.model === 'string' ? data.model : model,
      usage: {
        promptTokens: tokenCount(data.usage?.prompt_tokens),
        totalTokens: tokenCount(data.usage?.total_tokens),
      },
    }
  }
}

/**
 * Creates an OpenAI embeddings provider instance.
 *
 * @param config - OpenAI-specific configuration (API key, model, base URL, dimensions).
 * @returns An `AIEmbeddingsProvider` backed by the OpenAI Embeddings API.
 */
export function createProvider(config?: OpenaiEmbeddingsConfig): AIEmbeddingsProvider {
  return new OpenaiEmbeddingsProvider(config)
}
