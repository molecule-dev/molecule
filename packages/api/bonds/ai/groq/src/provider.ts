/**
 * Groq implementation of `AIProvider`.
 *
 * Calls `POST /chat/completions` on Groq's OpenAI-compatible REST API through
 * the bond's own `fetch` transport and maps the reply to the core
 * `ChatEvent`s, the same way `@molecule/api-ai-openai` does, so one handler
 * can dispatch to either provider.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  AIProvider,
  AiRateLimitEvent,
  ChatEvent,
  ChatParams,
  ProviderResponseMeta,
} from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

import { GROQ_DEFAULT_MODEL } from './constants.js'
import { GroqApiError } from './errors.js'
import { buildChatBody, shouldStream } from './request.js'
import { parseCompletion, parseStream } from './response.js'
import { groqFetch, resolveApiKey, resolveBaseUrl, trackGroqFailure } from './transport.js'
import type { GroqConfig } from './types.js'
import { apiErrorEvent, httpErrorEvent, waitForRetry } from './utilities.js'

const logger = getLogger()

/** What a missing `GROQ_API_KEY` disables, for the config-missing message. */
const CAPABILITY = 'Groq AI chat'

/** The chat completions path under the base URL. */
const CHAT_PATH = '/chat/completions'

/** Output-token limit when neither the request nor the config sets one. */
const DEFAULT_MAX_TOKENS = 4096

/** How many times a rate-limited or overloaded request is sent again by default. */
const DEFAULT_MAX_RETRIES = 3

/** Deadline for a request whose caller passed no signal. */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Statuses worth sending again: a rate limit (429), Groq's own "flex tier at
 * capacity" (498) and an overloaded service (503).
 */
const RETRYABLE_STATUSES = new Set([429, 498, 503])

/**
 * The longest `retry-after` this bond waits out. Groq's daily limits answer
 * with waits of minutes to hours: sleeping a shorter time only earns the same
 * rejection again, so such a request fails at once instead.
 */
const MAX_RETRY_AFTER_SECONDS = 60

/** The longest exponential backoff when Groq names no `retry-after`. */
const MAX_BACKOFF_MS = 30_000

/**
 * Groq chat provider implementing the `AIProvider` interface.
 *
 * Nothing is read from the environment when it is constructed: the API key,
 * base URL and default model are resolved on every `chat()` call.
 */
export class GroqAIProvider implements AIProvider {
  /** The provider name used for named bonding (`setProvider('groq', provider)`). */
  readonly name = 'groq'
  private readonly config: GroqConfig

  /**
   * Creates the provider. No request is sent and no secret is read here.
   * @param config - Overrides for the values otherwise read from the environment.
   */
  constructor(config: GroqConfig = {}) {
    this.config = config
  }

  /**
   * Decide whether a rejected attempt is sent again, and tell the host's
   * rate-limit callbacks about it either way.
   *
   * @param error - The rejected response.
   * @param attempt - The 0-based attempt that was rejected.
   * @param model - The model the request targeted.
   * @param params - The caller's chat parameters (for `onProviderWait`).
   * @returns The delay before the next attempt in milliseconds, or `undefined` to stop.
   */
  private planRetry(
    error: GroqApiError,
    attempt: number,
    model: string,
    params: ChatParams,
  ): number | undefined {
    if (!RETRYABLE_STATUSES.has(error.status)) return undefined

    const { retryAfterSeconds } = error
    const maxRetries = this.config.maxRetries ?? DEFAULT_MAX_RETRIES
    const willRetry =
      attempt < maxRetries &&
      (retryAfterSeconds === undefined || retryAfterSeconds <= MAX_RETRY_AFTER_SECONDS)
    // Additive jitter (<500ms): callers rejected together must not sleep
    // identical delays and arrive again as the same burst.
    const retryInMs = willRetry
      ? Math.ceil(
          retryAfterSeconds !== undefined
            ? retryAfterSeconds * 1000
            : Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS),
        ) + Math.floor(Math.random() * 500)
      : 0

    const message = error.body?.message?.slice(0, 500)
    const event: AiRateLimitEvent = {
      provider: this.name,
      model,
      status: error.status,
      attempt: attempt + 1,
      willRetry,
      retryInMs,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(error.code || message
        ? {
            upstreamError: {
              ...(error.code ? { type: error.code } : {}),
              ...(message ? { message } : {}),
            },
          }
        : {}),
    }
    try {
      this.config.onRateLimit?.(event)
    } catch (callbackError) {
      // Host-app telemetry; its failure must never break the request.
      logger.warn('onRateLimit callback threw', { error: callbackError })
    }
    if (!willRetry) return undefined

    try {
      params.onProviderWait?.(event)
    } catch (callbackError) {
      logger.warn('onProviderWait callback threw', { error: callbackError })
    }
    logger.warn('Groq API rate limited, retrying', {
      status: error.status,
      code: error.code,
      attempt: attempt + 1,
      retryInMs,
    })
    return retryInMs
  }

  /**
   * Report a terminal rejection to the caller's diagnostics hook and build the
   * sanitized event for the client.
   *
   * @param error - The rejected response.
   * @param params - The caller's chat parameters (for `onProviderHttpError`).
   * @returns The `error` ChatEvent to yield.
   */
  private rejectedEvent(error: GroqApiError, params: ChatParams): ChatEvent {
    logger.error('Groq API error', { status: error.status, code: error.code })
    try {
      params.onProviderHttpError?.(error.status, error.body?.message ?? `HTTP ${error.status}`)
    } catch (callbackError) {
      logger.warn('onProviderHttpError callback threw', { error: callbackError })
    }
    return httpErrorEvent(error)
  }

  /**
   * Send a chat request and yield `ChatEvent`s.
   *
   * A Groq rejection or a transport failure is yielded as a sanitized `error`
   * event (and reported to `trackBondFailure`), never thrown. Two things are
   * thrown: the caller's own abort, and the config-missing error when
   * `GROQ_API_KEY` is not set.
   *
   * @param params - Chat parameters.
   * @yields {ChatEvent} Thinking, text and tool events, then `done` with token usage (or `error`).
   */
  async *chat(params: ChatParams): AsyncIterable<ChatEvent> {
    // Read on every call, never at import or construction time, so a key
    // resolved into the environment later is the one used.
    const apiKey = resolveApiKey({
      apiKey: this.config.apiKey,
      operation: 'chat',
      capability: CAPABILITY,
    })
    const baseUrl = resolveBaseUrl(this.config.baseUrl)
    const model =
      params.model || this.config.defaultModel || process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL
    const useStream = shouldStream(params)
    const body = buildChatBody(params, {
      model,
      maxTokens: params.maxTokens ?? this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
      temperature: params.temperature ?? this.config.temperature,
      stream: useStream,
    })
    if (params.serverTools?.length) {
      logger.warn('Groq provider does not send serverTools; they were left out of the request', {
        serverTools: params.serverTools.map((tool) => tool.type),
      })
    }

    // Per-call correlation (see ChatParams.requestId): a header, never the
    // body's `user`, which is the stable per-user abuse-attribution value.
    const requestId = params.requestId ?? randomUUID()
    const meta: ProviderResponseMeta = { requestId, endpoint: `${baseUrl}${CHAT_PATH}` }

    // The caller's signal owns the request's lifetime when there is one;
    // otherwise the bond's own deadline covers every attempt and the stream.
    const deadline = params.signal
      ? undefined
      : AbortSignal.timeout(this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const signal = params.signal ?? deadline

    let response: Response
    for (let attempt = 0; ; attempt++) {
      try {
        response = await groqFetch({
          operation: 'chat',
          capability: CAPABILITY,
          method: 'POST',
          path: CHAT_PATH,
          apiKey,
          baseUrl,
          body,
          headers: { 'X-Mol-Request-Id': requestId },
          signal: params.signal,
          deadline,
        })
        break
      } catch (error) {
        // The CALLER's own abort is theirs to see.
        if (params.signal?.aborted) throw error
        if (!(error instanceof GroqApiError)) {
          // No response arrived: DNS, TLS, a reset connection, or the bond's
          // deadline. A raw `TypeError: fetch failed` escaping this generator
          // carries no `errorKey`, so the caller could not classify it.
          logger.error('Groq request failed before a response arrived', { error })
          yield apiErrorEvent()
          return
        }
        const retryInMs = this.planRetry(error, attempt, model, params)
        if (retryInMs !== undefined) {
          await waitForRetry(retryInMs, signal)
          // An abort during the wait ends the retry. The caller's abort is
          // rethrown with their own reason. The bond's deadline is not a
          // cancellation: it answers with the rejection it was waiting out.
          if (params.signal?.aborted) throw params.signal.reason
          if (!signal?.aborted) continue
        }
        yield this.rejectedEvent(error, params)
        return
      }
    }

    // Groq's id for this request: the handle a support investigation needs.
    const traceId = response.headers.get('x-request-id')
    if (traceId) meta.traceId = traceId

    try {
      if (useStream) {
        yield* parseStream(response, meta)
        return
      }
      // `json()` rejects on a 2xx body that is not JSON (a proxy's
      // interstitial page) and on a connection that dies mid-body.
      const data: unknown = await response.json()
      yield* parseCompletion(data, meta)
    } catch (error) {
      // A body that dies mid-response would escape as a raw TypeError with no
      // `errorKey`. The caller's own abort is the one exception.
      if (params.signal?.aborted) throw error
      trackGroqFailure('chat', 'GroqResponseInterrupted')
      logger.error('Groq response body could not be read to the end', { error })
      yield apiErrorEvent()
    }
  }
}

/**
 * Create a Groq AI provider instance.
 *
 * @param config - Groq-specific configuration. Everything left out is read from the environment on each request.
 * @returns An `AIProvider` backed by Groq's chat completions API.
 */
export function createProvider(config?: GroqConfig): AIProvider {
  return new GroqAIProvider(config)
}

/**
 * The provider implementation, configured from the environment
 * (`GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_BASE_URL`) on each request. Importing it
 * reads no secret and sends nothing.
 */
export const provider: AIProvider = createProvider()
