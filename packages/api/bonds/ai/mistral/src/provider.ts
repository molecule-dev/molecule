/**
 * Mistral implementation of `AIProvider`.
 *
 * Calls Mistral's Chat Completions API (`POST /chat/completions`) through the
 * global `fetch` — no SDK. Mirrors the shape of `@molecule/api-ai-openai` so
 * the same handler code can dispatch to either provider.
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
  AiRateLimitCallback,
  AiRateLimitEvent,
  ChatEvent,
  ChatParams,
  ProviderResponseMeta,
} from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

import { buildChatBody } from './messages.js'
import { parseCompletion, parseCompletionStream } from './stream.js'
import {
  apiErrorFrom,
  networkFailureName,
  parseErrorBody,
  reportFailure,
  requestHeaders,
  resolveApiKey,
  resolveBaseUrl,
  resolveModel,
} from './transport.js'
import type { MistralConfig } from './types.js'
import { apiErrorEvent, isRecord } from './utilities.js'

const logger = getLogger()

/** Output-token limit used when neither the call nor the config sets one. */
const DEFAULT_MAX_TOKENS = 4096

/** How long a request may run when the caller passes no abort signal. */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

/** How many times a rate-limited or overloaded request is sent again. */
const MAX_RETRIES = 3

/** A response from Mistral, with its body text when the retry loop already read it. */
interface Dispatched {
  response: Response
  /** The body of a 429/503 response. A body reads only once, so it is carried along. */
  rejectedBody?: string
}

/**
 * Read a `Retry-After` header, which is either a number of seconds or an HTTP date.
 *
 * @param value - The header value.
 * @returns The wait in seconds, or `undefined` when the header is absent or unreadable.
 */
function parseRetryAfter(value: string | null): number | undefined {
  const text = value?.trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) return Number(text)
  const at = Date.parse(text)
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

/**
 * Wait, ending early when the signal aborts.
 *
 * @param ms - How long to wait.
 * @param signal - The request's abort signal.
 * @returns A promise that resolves when the wait is over or the signal aborts.
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    // A signal that aborted before this wait began never fires `abort` again,
    // so a listener registered now would never run.
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      // `{ once: true }` only removes the listener when abort FIRES; a caller
      // signal reused across requests would otherwise collect one per retry.
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Choose the sentence the end user sees for a rejected request. Every branch
 * stays distinguishable, because the caller decides from it whether to retry.
 *
 * @param status - HTTP status of the rejection.
 * @param detail - Mistral's explanation.
 * @returns The client-facing message.
 */
function clientMessageFor(status: number, detail: string): string {
  if (status === 429) return 'AI rate limit exceeded. Please try again shortly.'
  if (status === 402) return 'AI service is unavailable — provider credit balance too low.'
  if (status === 401) return 'AI service configuration error (HTTP 401) — the API key was rejected.'
  if (status === 403) {
    return 'AI service configuration error (HTTP 403) — the API key is not allowed to make this request.'
  }
  if (status === 400 || status === 404 || status === 422) {
    return (status === 400 || status === 422) &&
      /too large for model|context.*length|too many tokens|prompt is too long/i.test(detail)
      ? "Conversation too long for the model's context window."
      : 'AI request was invalid — check the model and request parameters.'
  }
  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return 'AI service is temporarily overloaded. Please try again in a moment.'
  }
  return `AI service error (HTTP ${status}). Please try again.`
}

/**
 * Mistral Chat Completions provider implementing the `AIProvider` interface.
 *
 * Nothing is read from the environment when it is constructed: the API key,
 * base URL and default model are resolved on every `chat()` call.
 */
export class MistralAIProvider implements AIProvider {
  readonly name = 'mistral'
  private readonly config: MistralConfig

  constructor(config: MistralConfig = {}) {
    this.config = config
  }

  /**
   * Send a chat request and yield streamed `ChatEvent`s. A Mistral failure — a
   * rejected request, a network failure, a cut stream — is yielded as an
   * `error` event rather than thrown.
   *
   * @param params - Chat parameters.
   * @yields {ChatEvent}
   * @throws {Error} The tagged config-missing error when `MISTRAL_API_KEY` is not set.
   */
  async *chat(params: ChatParams): AsyncIterable<ChatEvent> {
    const apiKey = resolveApiKey(this.config, 'chat', 'Mistral AI chat')
    const url = `${resolveBaseUrl(this.config)}/chat/completions`
    const requestedModel = params.model ?? resolveModel(this.config)
    const model = this.config.modelMap?.[requestedModel] ?? requestedModel
    const maxTokens = params.maxTokens ?? this.config.maxTokens ?? DEFAULT_MAX_TOKENS
    const useStream = params.stream !== false

    // Per-call correlation (see ChatParams.requestId), carried in a header:
    // Mistral's request body has no field for it.
    const requestId = params.requestId ?? randomUUID()
    const meta: ProviderResponseMeta = { requestId, endpoint: url }
    const signal = params.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    const init: RequestInit = {
      method: 'POST',
      headers: requestHeaders(apiKey, {
        'Content-Type': 'application/json',
        ...(useStream ? { Accept: 'text/event-stream' } : {}),
        'X-Mol-Request-Id': requestId,
      }),
      body: JSON.stringify(buildChatBody(params, model, maxTokens, useStream)),
      redirect: 'error',
      signal,
    }

    let dispatched: Dispatched
    try {
      dispatched = await this.dispatch(url, init, model, signal, params)
    } catch (error) {
      // The CALLER's own abort is theirs to see. Everything else reaching here
      // is a transport failure before any response arrived: DNS, TLS, a
      // connection reset, or this bond's own default timeout. A raw
      // `TypeError: fetch failed` escaping this generator carries no
      // `errorKey`, so it is answered with the same event every other failure
      // of this method yields.
      if (params.signal?.aborted) throw error
      reportFailure('chat', networkFailureName(error))
      logger.error('Mistral request failed before a response arrived', { error })
      yield apiErrorEvent()
      return
    }
    const { response } = dispatched

    if (!response.ok) {
      yield await this.rejection(response, dispatched.rejectedBody, params)
      return
    }

    // Whatever the transport exposes about this call — the handle a vendor
    // investigation needs.
    const traceId =
      response.headers.get('mistral-correlation-id') ??
      response.headers.get('x-kong-request-id') ??
      response.headers.get('x-request-id')
    if (traceId) meta.traceId = traceId

    // A body that dies while it is read (a connection reset, a proxy cut, the
    // default timeout firing) rejects with a raw TypeError/DOMException. The
    // CALLER's own abort is rethrown; anything else becomes the error event.
    try {
      if (useStream) {
        yield* parseCompletionStream(response, meta)
        return
      }
      // A 2xx body that is not a JSON object (a proxy interstitial, a captive
      // portal) is a failure, not an empty reply.
      const data: unknown = await response.json()
      if (!isRecord(data))
        throw new SyntaxError('Mistral returned a body that is not a JSON object')
      yield* parseCompletion(data, meta)
    } catch (error) {
      if (params.signal?.aborted) throw error
      reportFailure('chat', useStream ? 'MistralStreamInterrupted' : 'MistralInvalidResponse')
      logger.error('Mistral response body could not be read', { stream: useStream, error })
      yield apiErrorEvent()
    }
  }

  /**
   * Send the request, waiting and sending it again while Mistral answers 429
   * (rate limited) or 503 (overloaded), up to `MAX_RETRIES` times.
   *
   * @param url - The endpoint URL.
   * @param init - The fetch options.
   * @param model - The model the request targets, for the rate-limit callbacks.
   * @param signal - The request's abort signal (the caller's, or the default timeout).
   * @param params - The caller's chat parameters.
   * @returns The last response, with its body text when it was a 429/503.
   */
  private async dispatch(
    url: string,
    init: RequestInit,
    model: string,
    signal: AbortSignal,
    params: ChatParams,
  ): Promise<Dispatched> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, init)
      if (response.status !== 429 && response.status !== 503) return { response }

      // Read the body once: an unread body pins its connection, and the body
      // is what says why the request was refused.
      let rejectedBody = ''
      try {
        rejectedBody = await response.text()
      } catch (error) {
        // The caller's cancellation ends the request with their own error.
        // This bond's own timeout is a deadline, not a cancellation: it only
        // loses the reason, and the body counts as read.
        if (params.signal?.aborted) throw params.signal.reason
        if (signal.aborted) return { response, rejectedBody }
        logger.debug('Mistral rejected response body could not be read', { error })
      }

      const upstream = parseErrorBody(rejectedBody)
      const upstreamType = upstream?.type ?? upstream?.code
      const willRetry = attempt < MAX_RETRIES
      const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'))
      // Additive jitter (<500ms): concurrent callers rejected together must
      // not sleep identical delays and re-arrive as the same burst.
      const retryInMs = willRetry
        ? (retryAfterSeconds !== undefined
            ? Math.min(retryAfterSeconds * 1000, 60_000)
            : Math.min(1000 * 2 ** attempt, 30_000)) + Math.floor(Math.random() * 500)
        : 0
      const event: AiRateLimitEvent = {
        provider: this.name,
        model,
        status: response.status,
        attempt: attempt + 1,
        willRetry,
        retryInMs,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        ...(upstream && (upstreamType || upstream.message)
          ? {
              upstreamError: {
                ...(upstreamType ? { type: upstreamType } : {}),
                ...(upstream.message ? { message: upstream.message } : {}),
              },
            }
          : {}),
      }
      this.notify('onRateLimit', this.config.onRateLimit, event)
      if (!willRetry) return { response, rejectedBody }

      this.notify('onProviderWait', params.onProviderWait, event)
      logger.warn('Mistral API rate limited, retrying', {
        status: response.status,
        attempt: attempt + 1,
        retryInMs,
        ...(upstreamType ? { upstreamType } : {}),
      })
      await sleep(retryInMs, signal)
      // The caller's abort during the wait stays the caller's to see; this
      // bond's own timeout ends the retries and reports the last rejection.
      if (params.signal?.aborted) throw params.signal.reason
      if (signal.aborted) return { response, rejectedBody }
    }
  }

  /**
   * Call a host callback, which must never break the request.
   *
   * @param label - The callback's name, for the log.
   * @param callback - The callback, when one is configured.
   * @param event - The rate-limit event to report.
   */
  private notify(
    label: string,
    callback: AiRateLimitCallback | undefined,
    event: AiRateLimitEvent,
  ): void {
    try {
      callback?.(event)
    } catch (error) {
      logger.warn(`${label} callback threw`, { error })
    }
  }

  /**
   * Report a rejected request and build the `error` event for it.
   *
   * @param response - The non-2xx response.
   * @param rejectedBody - Its body text, when the retry loop already read it.
   * @param params - The caller's chat parameters.
   * @returns The `error` ChatEvent to yield.
   */
  private async rejection(
    response: Response,
    rejectedBody: string | undefined,
    params: ChatParams,
  ): Promise<ChatEvent> {
    let text = rejectedBody ?? ''
    if (rejectedBody === undefined) {
      try {
        text = await response.text()
      } catch (error) {
        // The status is already known; an unreadable detail only shortens the message.
        if (params.signal?.aborted) throw error
        logger.warn('Mistral API error body could not be read', { status: response.status, error })
      }
    }

    const error = apiErrorFrom(response.status, text)
    const detail = error.body?.message ?? `HTTP ${error.status}`
    reportFailure('chat', `MistralHttp${error.status}`, error.code)
    logger.error('Mistral API error', { status: error.status, code: error.code, detail })
    try {
      params.onProviderHttpError?.(error.status, detail)
    } catch (_error) {
      // A host telemetry failure cannot replace the original rejection.
      logger.warn('Mistral provider HTTP error callback threw')
    }
    return {
      type: 'error',
      message: clientMessageFor(error.status, detail),
      errorKey: 'ai.error.apiError',
    }
  }
}

/**
 * Create a Mistral AI provider instance.
 *
 * @param config - Mistral-specific configuration. Unset fields are read from the environment on each call.
 * @returns An `AIProvider` backed by Mistral's Chat Completions API.
 */
export function createProvider(config?: MistralConfig): AIProvider {
  return new MistralAIProvider(config)
}

/**
 * The provider implementation, configured from the environment
 * (`MISTRAL_API_KEY`, `MISTRAL_MODEL`, `MISTRAL_BASE_URL`). Safe to import and
 * bond before secrets are resolved: nothing is read until the first `chat()` call.
 */
export const provider: AIProvider = createProvider()
