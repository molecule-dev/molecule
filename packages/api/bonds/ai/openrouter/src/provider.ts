/**
 * OpenRouter implementation of `AIProvider`.
 *
 * Calls `POST /chat/completions` on OpenRouter's REST API through the bond's
 * own `fetch` transport and maps the reply to the core `ChatEvent`s, the same
 * way `@molecule/api-ai-openai` does on its chat-completions path, so one
 * handler can dispatch to either provider.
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

import { OPENROUTER_DEFAULT_MODEL } from './constants.js'
import { OpenRouterApiError } from './errors.js'
import { buildChatBody } from './request.js'
import { parseCompletion, parseStream, type ResponseContext } from './response.js'
import {
  attributionHeaders,
  openrouterFetch,
  resolveApiKey,
  resolveBaseUrl,
  trackOpenRouterFailure,
} from './transport.js'
import type { OpenRouterConfig } from './types.js'
import { apiErrorEvent, httpErrorEvent, waitForRetry } from './utilities.js'

const logger = getLogger()

/** The chat completions path under the base URL. */
const CHAT_PATH = '/chat/completions'

/** Output-token limit when neither the request nor the config sets one. */
const DEFAULT_MAX_TOKENS = 4096

/** How many times a rate-limited or unavailable request is sent again by default. */
const DEFAULT_MAX_RETRIES = 3

/** Deadline for a request whose caller passed no signal. */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Statuses worth sending again: a rate limit (429) and OpenRouter finding no
 * available provider for the model right now (503). A 402 (no credits left)
 * is not: waiting does not refill the balance.
 */
const RETRYABLE_STATUSES = new Set([429, 503])

/**
 * The longest `retry-after` this bond waits out. A daily limit (OpenRouter's
 * free-model quota) answers with a wait of hours: sleeping a shorter time only
 * earns the same rejection again, so such a request fails at once instead.
 */
const MAX_RETRY_AFTER_SECONDS = 60

/** The longest exponential backoff when OpenRouter names no `retry-after`. */
const MAX_BACKOFF_MS = 30_000

/**
 * OpenRouter chat provider implementing the `AIProvider` interface.
 *
 * Nothing is read from the environment when it is constructed: the API key,
 * base URL, default model and attribution headers are resolved on every
 * `chat()` call.
 */
export class OpenRouterAIProvider implements AIProvider {
  /** The provider name used for named bonding (`setProvider('openrouter', provider)`). */
  readonly name = 'openrouter'
  private readonly config: OpenRouterConfig

  /**
   * Creates the provider. No request is sent and no secret is read here.
   * @param config - Overrides for the values otherwise read from the environment.
   */
  constructor(config: OpenRouterConfig = {}) {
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
    error: OpenRouterApiError,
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
    logger.warn('OpenRouter API rate limited, retrying', {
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
  private rejectedEvent(error: OpenRouterApiError, params: ChatParams): ChatEvent {
    logger.error('OpenRouter API error', { status: error.status, code: error.code })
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
   * An OpenRouter rejection or a transport failure is yielded as a sanitized
   * `error` event (and reported to `trackBondFailure`), never thrown. Two
   * things are thrown: the caller's own abort, and the config-missing error
   * when `OPENROUTER_API_KEY` is not set.
   *
   * @param params - Chat parameters.
   * @yields {ChatEvent} Thinking, text and tool events, then `done` with token usage (or `error`).
   */
  async *chat(params: ChatParams): AsyncIterable<ChatEvent> {
    // Read on every call, never at import or construction time, so a key
    // resolved into the environment later is the one used.
    const apiKey = resolveApiKey(this.config.apiKey, 'chat')
    const baseUrl = resolveBaseUrl(this.config.baseUrl)
    const model =
      params.model ||
      this.config.defaultModel ||
      process.env.OPENROUTER_MODEL ||
      OPENROUTER_DEFAULT_MODEL
    const useStream = params.stream !== false
    const body = buildChatBody(params, {
      model,
      maxTokens: params.maxTokens ?? this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
      temperature: params.temperature ?? this.config.temperature,
      stream: useStream,
      fallbackModels: this.config.fallbackModels,
      providerPreferences: this.config.providerPreferences,
    })
    if (params.serverTools?.length) {
      logger.warn(
        'OpenRouter provider does not send serverTools; they were left out of the request',
        { serverTools: params.serverTools.map((tool) => tool.type) },
      )
    }

    // Per-call correlation (see ChatParams.requestId): a header, never the
    // body's `user`, which is the stable per-user abuse-attribution value.
    const requestId = params.requestId ?? randomUUID()
    const meta: ProviderResponseMeta = { requestId, endpoint: `${baseUrl}${CHAT_PATH}` }
    const headers = {
      ...attributionHeaders({ siteUrl: this.config.siteUrl, appName: this.config.appName }),
      'X-Mol-Request-Id': requestId,
    }

    // The caller's signal owns the request's lifetime when there is one;
    // otherwise the bond's own deadline covers every attempt and the stream.
    const deadline = params.signal
      ? undefined
      : AbortSignal.timeout(this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const signal = params.signal ?? deadline

    let response: Response
    for (let attempt = 0; ; attempt++) {
      try {
        response = await openrouterFetch({
          operation: 'chat',
          method: 'POST',
          path: CHAT_PATH,
          apiKey,
          baseUrl,
          body,
          headers,
          signal: params.signal,
          deadline,
        })
        break
      } catch (error) {
        // The CALLER's own abort is theirs to see.
        if (params.signal?.aborted) throw error
        if (!(error instanceof OpenRouterApiError)) {
          // No response arrived: DNS, TLS, a reset connection, or the bond's
          // deadline. A raw `TypeError: fetch failed` escaping this generator
          // carries no `errorKey`, so the caller could not classify it.
          logger.error('OpenRouter request failed before a response arrived', { error })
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

    // A transport-level trace id: the handle a support investigation needs.
    const traceId = response.headers.get('x-request-id') ?? response.headers.get('cf-ray')
    if (traceId) meta.traceId = traceId
    const context: ResponseContext = {
      meta,
      endUserId: params.endUserId,
      onUsage: this.config.onUsage,
    }

    try {
      if (useStream) {
        yield* parseStream(response, context)
        return
      }
      // `json()` rejects on a 2xx body that is not JSON (a proxy's
      // interstitial page) and on a connection that dies mid-body.
      const data: unknown = await response.json()
      yield* parseCompletion(data, context)
    } catch (error) {
      // A body that dies mid-response would escape as a raw TypeError with no
      // `errorKey`. The caller's own abort is the one exception.
      if (params.signal?.aborted) throw error
      trackOpenRouterFailure('chat', 'OpenRouterResponseInterrupted')
      logger.error('OpenRouter response body could not be read to the end', { error })
      yield apiErrorEvent()
    }
  }
}

/**
 * Create an OpenRouter AI provider instance.
 *
 * @param config - OpenRouter-specific configuration. Everything left out is read from the environment on each request.
 * @returns An `AIProvider` backed by OpenRouter's chat completions API.
 */
export function createProvider(config?: OpenRouterConfig): AIProvider {
  return new OpenRouterAIProvider(config)
}

/**
 * The provider implementation, configured from the environment
 * (`OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_SITE_URL`,
 * `OPENROUTER_APP_NAME`, `OPENROUTER_BASE_URL`) on each request. Importing it
 * reads no secret and sends nothing.
 */
export const provider: AIProvider = createProvider()
