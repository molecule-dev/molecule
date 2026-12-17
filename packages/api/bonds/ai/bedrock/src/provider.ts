/**
 * Amazon Bedrock implementation of `AIProvider`, over the Converse and
 * ConverseStream REST APIs.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { AIProvider, ChatEvent, ChatParams, ProviderResponseMeta } from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

import {
  BEDROCK_DEFAULT_MAX_TOKENS,
  BEDROCK_DEFAULT_MODEL,
  BEDROCK_DEFAULT_TIMEOUT_MS,
  BEDROCK_MAX_RETRIES,
} from './constants.js'
import { BedrockApiError, BedrockEventStreamError } from './errors.js'
import { buildConverseRequest } from './request.js'
import {
  type ConverseResponseContext,
  parseConverseResponse,
  parseConverseStream,
} from './response.js'
import {
  bedrockFetch,
  converseUrl,
  resolveBaseUrl,
  resolveCredentials,
  resolveRegion,
  trackBedrockFailure,
} from './transport.js'
import type { BedrockConfig } from './types.js'
import { apiErrorEvent, waitForRetry } from './utilities.js'

const logger = getLogger()

/** A `retry-after` longer than this is not slept through: the request fails at once. */
const MAX_RETRY_AFTER_SECONDS = 60

/** AWS error types that mean the request was throttled or the account's quota is used up. */
const RATE_LIMIT_CODES = new Set([
  'ThrottlingException',
  'ModelNotReadyException',
  'ServiceQuotaExceededException',
  'TooManyRequestsException',
])

/** AWS error types that mean the credentials or their permissions are wrong. */
const AUTH_CODES = new Set([
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'ExpiredTokenException',
  'IncompleteSignatureException',
  'MissingAuthenticationTokenException',
])

/** What a Bedrock validation message says when the conversation is too long for the model. */
const CONTEXT_LENGTH_PATTERN =
  /too long|too many (input )?tokens|context (length|window)|maximum context|exceeds? the max/i

/**
 * Map a rejection to the client-facing `error` event. The message is a fixed,
 * safe sentence — never AWS's own text, which can name the account, the model
 * ARN or the IAM principal.
 *
 * @param error - The rejected response.
 * @returns The `error` ChatEvent.
 */
function httpErrorEvent(error: BedrockApiError): ChatEvent {
  const { status, code } = error
  const detail = error.body?.message ?? ''
  const message =
    status === 429 || (code !== undefined && RATE_LIMIT_CODES.has(code))
      ? 'AI rate limit exceeded. Please try again shortly.'
      : status === 401 || status === 403 || (code !== undefined && AUTH_CODES.has(code))
        ? 'AI service configuration error.'
        : status === 400 && CONTEXT_LENGTH_PATTERN.test(detail)
          ? "Conversation too long for the model's context window."
          : status === 400 || status === 404
            ? 'AI request was invalid — check the model and request parameters.'
            : status === 502 || status === 503
              ? 'AI service is temporarily overloaded. Please try again in a moment.'
              : 'AI service error. Please try again.'
  return { type: 'error', message, errorKey: 'ai.error.apiError' }
}

/**
 * Amazon Bedrock provider implementing the `AIProvider` interface. Requests
 * are signed with AWS Signature Version 4; credentials, region, model and base
 * URL are read from the config or, on each request, the environment.
 */
export class BedrockAIProvider implements AIProvider {
  readonly name = 'bedrock'
  private readonly config: BedrockConfig

  /**
   * Store the configuration. Nothing is read from the environment here.
   * @param config - Bedrock-specific configuration.
   */
  constructor(config: BedrockConfig = {}) {
    this.config = { ...config }
  }

  /**
   * Decide whether a rejection is retried, and report it to the rate-limit
   * callbacks. Only throttling (429) and unavailability (503) are retried, up
   * to 3 times, waiting the service's `retry-after` or an exponential backoff
   * with jitter; a `retry-after` over 60 seconds fails at once.
   *
   * @param error - The rejected response.
   * @param attempt - The 0-based attempt that was rejected.
   * @param model - The requested model.
   * @param params - The caller's chat parameters (for `onProviderWait`).
   * @returns The delay before the next attempt in ms, or `undefined` when the rejection is final.
   */
  private planRetry(
    error: BedrockApiError,
    attempt: number,
    model: string,
    params: ChatParams,
  ): number | undefined {
    if (error.status !== 429 && error.status !== 503) return undefined
    const retryAfter = error.retryAfterSeconds
    const willRetry =
      attempt < BEDROCK_MAX_RETRIES &&
      (retryAfter === undefined || retryAfter <= MAX_RETRY_AFTER_SECONDS)
    const retryInMs = willRetry
      ? (retryAfter !== undefined ? retryAfter * 1000 : Math.min(1000 * 2 ** attempt, 30_000)) +
        // Jitter, so callers throttled together do not return as one burst.
        Math.floor(Math.random() * 500)
      : 0
    const event = {
      provider: this.name,
      model,
      status: error.status,
      attempt: attempt + 1,
      willRetry,
      retryInMs,
      ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
      ...(error.code || error.body?.message
        ? {
            upstreamError: {
              ...(error.code ? { type: error.code } : {}),
              ...(error.body?.message ? { message: error.body.message.slice(0, 500) } : {}),
            },
          }
        : {}),
    }
    for (const callback of [
      this.config.onRateLimit,
      willRetry ? params.onProviderWait : undefined,
    ]) {
      try {
        callback?.(event)
      } catch (callbackError) {
        // Host-app telemetry; its failure must never break the request.
        logger.warn('Bedrock rate-limit callback threw', { error: callbackError })
      }
    }
    if (!willRetry) return undefined
    logger.warn('Amazon Bedrock throttled the request, retrying', {
      status: error.status,
      code: error.code,
      attempt: attempt + 1,
      retryInMs,
    })
    return retryInMs
  }

  /**
   * Report a final rejection to the caller's diagnostics hook and build the
   * sanitized event for the client.
   *
   * @param error - The rejected response.
   * @param params - The caller's chat parameters (for `onProviderHttpError`).
   * @returns The `error` ChatEvent to yield.
   */
  private rejectedEvent(error: BedrockApiError, params: ChatParams): ChatEvent {
    logger.error('Amazon Bedrock API error', { status: error.status, code: error.code })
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
   * A Bedrock rejection, a transport failure or a broken stream is yielded as a
   * sanitized `error` event (and reported to `trackBondFailure`), never thrown.
   * Two things are thrown: the caller's own abort, and the configuration
   * errors — the tagged config-missing error when `AWS_ACCESS_KEY_ID` or
   * `AWS_SECRET_ACCESS_KEY` is not set, and an invalid region name.
   *
   * @param params - Chat parameters.
   * @yields {ChatEvent} Thinking, text and tool events, then `done` with token usage (or `error`).
   */
  async *chat(params: ChatParams): AsyncIterable<ChatEvent> {
    // Read on every call, never at import or construction time, so values
    // resolved into the environment later are the ones used.
    const credentials = resolveCredentials(this.config, 'chat')
    const region = resolveRegion(this.config.region)
    const baseUrl = resolveBaseUrl(this.config.baseUrl, region)
    const model =
      params.model || this.config.defaultModel || process.env.BEDROCK_MODEL || BEDROCK_DEFAULT_MODEL
    const useStream = params.stream !== false
    const requestId = params.requestId ?? randomUUID()

    if (params.serverTools?.length) {
      logger.warn('Amazon Bedrock provider does not send serverTools; they were left out', {
        serverTools: params.serverTools.map((tool) => tool.type),
      })
    }

    const body = JSON.stringify(
      buildConverseRequest(params, {
        maxTokens: params.maxTokens ?? this.config.maxTokens ?? BEDROCK_DEFAULT_MAX_TOKENS,
        temperature: params.temperature ?? this.config.temperature,
        requestId,
      }),
    )
    const url = converseUrl(baseUrl, model, useStream)
    const meta: ProviderResponseMeta = { requestId, endpoint: url }

    // The caller's signal owns the request's lifetime when there is one;
    // otherwise the bond's own deadline covers every attempt and the stream.
    const deadline = params.signal
      ? undefined
      : AbortSignal.timeout(this.config.timeoutMs ?? BEDROCK_DEFAULT_TIMEOUT_MS)
    const signal = params.signal ?? deadline

    let response: Response
    for (let attempt = 0; ; attempt++) {
      try {
        response = await bedrockFetch({
          operation: 'chat',
          url,
          body,
          credentials,
          region,
          headers: { 'x-mol-request-id': requestId },
          signal: params.signal,
          deadline,
        })
        break
      } catch (error) {
        // The CALLER's own abort is theirs to see.
        if (params.signal?.aborted) throw error
        if (!(error instanceof BedrockApiError)) {
          // No response arrived: DNS, TLS, a reset connection, or the bond's
          // deadline. A raw `TypeError: fetch failed` escaping this generator
          // carries no `errorKey`, so the caller could not classify it.
          logger.error('Amazon Bedrock request failed before a response arrived', { error })
          yield apiErrorEvent()
          return
        }
        const retryInMs = this.planRetry(error, attempt, model, params)
        if (retryInMs !== undefined) {
          await waitForRetry(retryInMs, signal)
          // The caller's abort during the wait is rethrown with their reason.
          // The bond's deadline is not a cancellation: it answers with the
          // rejection it was waiting out.
          if (params.signal?.aborted) throw params.signal.reason
          if (!signal?.aborted) continue
        }
        yield this.rejectedEvent(error, params)
        return
      }
    }

    // AWS's request id: the handle an AWS support case needs.
    const traceId = response.headers.get('x-amzn-requestid')
    if (traceId) meta.traceId = traceId
    const context: ConverseResponseContext = { meta, operation: 'chat' }

    try {
      if (useStream) {
        yield* parseConverseStream(response, context)
        return
      }
      // `json()` rejects on a 2xx body that is not JSON (a proxy's
      // interstitial page) and on a connection that dies mid-body.
      const data: unknown = await response.json()
      yield* parseConverseResponse(data, context)
    } catch (error) {
      // A body that dies mid-response would escape as a raw TypeError with no
      // `errorKey`. The caller's own abort is the one exception.
      if (params.signal?.aborted) throw error
      trackBedrockFailure(
        'chat',
        error instanceof BedrockEventStreamError
          ? 'BedrockEventStreamInvalid'
          : 'BedrockResponseInterrupted',
      )
      logger.error('Amazon Bedrock response body could not be read to the end', {
        error,
        requestId,
        traceId: meta.traceId,
      })
      yield apiErrorEvent()
    }
  }
}

/**
 * Create an Amazon Bedrock AI provider instance.
 *
 * @param config - Bedrock-specific configuration. Everything left out is read from the environment on each request.
 * @returns An `AIProvider` backed by the Bedrock Converse API.
 */
export function createProvider(config?: BedrockConfig): AIProvider {
  return new BedrockAIProvider(config)
}

/**
 * The provider implementation, configured from the environment
 * (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`,
 * `BEDROCK_REGION` / `AWS_REGION`, `BEDROCK_MODEL`, `BEDROCK_BASE_URL`) on each
 * request. Importing it reads no secret and sends nothing.
 */
export const provider: AIProvider = createProvider()
